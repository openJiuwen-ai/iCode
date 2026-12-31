// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorInnerText, assertLocatorText, assertLocatorValue, assertLocatorHidden, assertLocatorDisabled, assertLocatorVisible } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chrysConfiguration } from '../../../domain/agent-adapter-icode/src/client/configuration/configuration.js'
import { nativeAgents, saveNativeAgent } from '../../../domain/agent-adapter-icode/src/client/configuration/native-agent.js'
import { ConfigurationOperations, configurationSaveRead } from '../../../foundation/agent-management/src/client/configuration-operations.js'
import { checkConfigurationSave, configurationTransport } from '../../../foundation/agent-management/contracts/configuration-transport.js'
import { isConfigurationSaveRejectedError } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-issues'
import { parseConfiguration } from '@icode-teams/internal-agent-adapter-ui/configuration-fields'
import { parseIcodeHooks } from '@icode-teams/internal-agent-domain/icode-hooks'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'

const hooksFile = 'version: 1\nsettings:\n  keep: true\nhooks:\n  - id: format\n    event: after_tool_call\n    enabled: true\n    run:\n      type: command\n      argv:\n        - echo\n        - hello\n  - id: teams.demo.audit\n    event: before_tool_call\n    run:\n      type: shell\n      shell: echo audit\n'
const codeProfile = { name: 'Code', id: 'builtin-code', instructions: 'Original', description: 'Example', tools: { mcp: [{ name: 'search', transport: 'http', url: 'https://example.test/mcp' }] }, model: { profile_id: '' }, skills: { paths: ['/existing'] }, metadata: { keep: 'unknown fields' } }

async function fixture(initialCategory = 'agent', version = '0.28.0', nativeWait?: Promise<void>, nativeOnlyModel = false, agentRoot?: string) {
  const requests: Array<Record<string, any>> = []
  const documents = new Map<string, { content: string; revision: string; model?: {effective: Record<string,unknown>; selectable: boolean} }>([
    ['agent:Code', { content: JSON.stringify(codeProfile, null, 2), revision: 'a'.repeat(64) }],
    ['hook:hooks-yaml', { content: hooksFile, revision: 'b'.repeat(64) }],
  ])
  if(nativeOnlyModel)documents.set('model:unicode',{content:'id: unicode\nname: Unicode\nmodel_id: example\n',revision:'e'.repeat(64)})
  const control = { rejectSave: false, saves: 0, failReadKey: '', nativeWait, nativeContent: undefined as string | undefined, saveNotice: undefined as string | undefined, issues: [] as Array<{ kind: string; path: string; code: string; message: string }>, detailIssues: [] as Array<{ kind: string; path: string; code: string; message: string }> }
  const compiled = await build({ stdin: { contents: `import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';import {chrysConfigurationPort} from './business/domain/agent-adapter-icode/src/client/ui/configuration-port.ts';
    window.dirty=false;window.native=0;window.nativeRequests=0;
    const request=async command=>{if(command.action==='chrys.configuration.read'&&!command.readMode)window.nativeRequests++;const answer=await fetch('/fixture/configuration',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(command)});const value=await answer.json();if(command.action==='chrys.configuration.read'&&!command.readMode)window.nativeRead=true;if(!answer.ok)throw Object.assign(new Error(value.error),{code:value.code});return value.result};
    window.controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(value){window.dirty=value},reportError(error){throw error}},chrysConfigurationPort({entry:'/test/chrys',target:'/test/chrys',configRoot:'/test/config',version:${JSON.stringify(version)}},request),()=>{window.native++;return {activate(){},selectCategory(){},hasDrafts(){return false},isBusy(){return false},getTargetLabel(){return '/test/chrys'},dispose(){}}});
    window.controller.selectCategory(${JSON.stringify(initialCategory)});`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' })
  const server = createServer((req, res) => {
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); return res.end(compiled.outputFiles[0].text) }
    if (req.method !== 'POST') { res.setHeader('content-type', 'text/html; charset=utf-8'); return res.end(`<style>${uiCss}</style><main class="framework-root" style="padding:24px;height:900px"></main><script type="module" src="/app.js"></script>`) }
    let data = ''
    req.on('data', chunk => { data += chunk })
    req.on('end', async () => {
      const input = JSON.parse(data); requests.push(input); res.setHeader('content-type', 'application/json')
      if (agentRoot) {
        const [agent] = await nativeAgents(agentRoot)
        if (!agent || control.failReadKey === input.key) { res.writeHead(400); return res.end(JSON.stringify({ error: 'iCode profile no longer exists' })) }
        if (input.action === 'chrys.configuration.list') return res.end(JSON.stringify({ result: { inventory: { target: input.target, readAt: new Date().toISOString(), resources: [agent.resource] } } }))
        if (input.action === 'chrys.configuration.read') return res.end(JSON.stringify({ result: { document: agent } }))
        if (input.action === 'chrys.configuration.save') {
          try {
            if (control.rejectSave) throw new Error('EBUSY')
            const document = await saveNativeAgent(agentRoot, agent.resource, input.content, input.expectedRevision)
            return res.end(JSON.stringify({ result: { document, saved: true } }))
          } catch (error) {
            res.writeHead(409)
            return res.end(JSON.stringify({ error: (error as Error).message, code: (error as NodeJS.ErrnoException).code }))
          }
        }
      }
      const id = `${input.kind}:${input.key}`
      const row = documents.get(id)
      if(input.action==='chrys.configuration.list'&&!input.readMode)await control.nativeWait
      const resource = (kind: string, key: string) => ({ kind, key, name: kind === 'hook' ? 'hooks.yaml' : key, ...(key === 'Code' ? { builtin: true } : {}) })
      const doc = (kind: string, key: string, value: { content: string; revision: string }) => ({ ...value, ...(version === '0.38.0' && kind === 'agent' ? { protectedFields: [['instructions'], ['compaction', 'last_words_template']] } : {}), resource: resource(kind, key), format: kind === 'hook' || kind === 'model' && !value.content.trimStart().startsWith('{') ? 'yaml' : 'json' })
      if (input.action === 'chrys.configuration.list') return res.end(JSON.stringify({ result: { inventory: { target: input.target, readAt: '2026-10-04T00:00:00Z', issues: control.issues, resources: [...documents.keys()].filter(key=>!nativeOnlyModel||!input.readMode||key!=='model:unicode').map(key => { const at = key.indexOf(':'); return { ...resource(key.slice(0, at), key.slice(at + 1)), ...(key.startsWith('hook:') ? { hookCount: 2 } : {}) } }) } } }))
      if (input.action === 'chrys.configuration.mcp') return res.end(JSON.stringify({ result: { agents: [...documents.entries()].filter(([key]) => key.startsWith('agent:')).map(([key, value]) => doc('agent', key.slice('agent:'.length), value)) } }))
      if (input.action === 'chrys.configuration.read' && input.key === control.failReadKey) { res.writeHead(400); return res.end(JSON.stringify({ error: 'Selected model source could not be read' })) }
      if (input.action === 'chrys.configuration.read' && row) {
        if (!input.readMode) await control.nativeWait
        return res.end(JSON.stringify({ result: { document: { ...doc(input.kind, input.key, row), ...(!input.readMode && control.nativeContent ? { content: control.nativeContent } : {}), issues: control.detailIssues } } }))
      }
      if (input.action === 'chrys.configuration.save') {
        if (control.rejectSave || (row?.revision ?? null) !== input.expectedRevision) { res.writeHead(409); return res.end(JSON.stringify({ error: 'Configuration changed; read it again before modifying' })) }
        control.saves++
        const value = { content: input.content, revision: String(control.saves).repeat(64) }
        documents.set(id, value); return res.end(JSON.stringify({ result: { saved: true, document: { ...doc(input.kind, input.key, value), saveNotice: control.saveNotice } } }))
      }
      res.writeHead(400); res.end(JSON.stringify({ error: 'unsupported test request' }))
    })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser()
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } }); page.setDefaultTimeout(5_000)
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
  return { page, requests, documents, control, async close() { await browser.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) } }
}

caseTest('Saving a native Agent display name immediately updates the list and editor title', {
  category: 'unit', reason: 'The real configuration editor consumes a verified native YAML save in a temporary directory. Both visible names must change without a manual refresh.', timeout: 30000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-agent-rename-'))
  try {
    await mkdir(join(root, 'agents'))
    const file = join(root, 'agents', 'role-source.yml')
    const original = 'name: Review\ndisplay_name: 原名称\ndescription: Check changes\ninstructions: Review\n'
    await writeFile(file, original)
    const f = await fixture('agent', '0.38.0', undefined, false, root)
    try {
      const title = f.page.locator('[data-title]'), list = f.page.locator('[data-list]')
      await title.filter({ hasText: '原名称' }).waitFor()
      await f.page.locator('[data-raw] summary').click()
      await f.page.getByLabel('原始配置文件内容', { exact: true }).fill(original.replace('原名称', '审阅助手'))
      await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
      await f.page.locator('[data-save-result-title]').getByText('保存成功', { exact: true }).waitFor()
      for (const node of [title, list]) {
        await assertLocatorInnerText(node, /审阅助手/)
        assert.doesNotMatch(await node.innerText(), /原名称/)
      }
      const [readBack] = await nativeAgents(root)
      assert.deepEqual([readBack.resource.key, readBack.resource.name, readBack.path], ['Review', '审阅助手', file])
    } finally { await f.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Local configuration appears before native enrichment and late results never overwrite a draft', {
  category: 'unit', reason: 'A controlled native response barrier exercises the real editor and iCode port, proving local visibility, draft retention and honest committed-save notices.', timeout: 60_000,
}, async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const f = await fixture('agent', '0.38.0', gate)
  try {
    await f.page.locator('[data-title]').filter({ hasText: 'Code' }).waitFor()
    await f.page.waitForFunction(() => (window as any).nativeRequests === 1)
    assert.ok(f.requests.some(input => input.action === 'chrys.configuration.list' && input.readMode === 'file'))
    await f.page.locator('[data-raw] summary').click()
    const source = f.page.getByLabel('原始配置文件内容', { exact: true })
    const draft = JSON.stringify({ ...codeProfile, description: 'Unsaved user change' }, null, 2)
    await source.fill(draft)
    f.control.nativeContent = JSON.stringify({ ...codeProfile, description: 'Late native projection' }, null, 2)
    const response = f.page.waitForResponse(r => r.request().postDataJSON()?.action === 'chrys.configuration.read' && !r.request().postDataJSON()?.readMode)
    release(); await response
    await f.page.waitForFunction(() => (window as any).nativeRead)
    assert.equal(await source.inputValue(), draft)
    assert.equal(await f.page.evaluate(() => (window as any).dirty), true)
    f.control.nativeContent = undefined
    f.control.saveNotice = '已保存；使用 Teams 校验，尚未完成 iCode 原生复核。'
    await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await f.page.getByRole('status').filter({ hasText: f.control.saveNotice }).waitFor()
    assert.equal(f.control.saves, 1)
    assert.equal(await f.page.evaluate(() => (window as any).dirty), false)
  } finally { release(); await f.close() }
})

caseTest('Save banners stay by the actions, collapse only success, and clear when the draft target changes', {
  category:'unit',reason:'The real editor and iCode port exercise success/error banners, controlled timers, manual close, draft preservation, two themes and a narrow viewport.',timeout:60_000,
},async()=>{
  const f=await fixture('agent'),errors:string[]=[]
  f.page.on('pageerror',error=>errors.push(error.message))
  try{
    await f.page.locator('[data-title]').getByText('Code',{exact:true}).waitFor()
    await f.page.clock.install()
    const source=f.page.getByLabel('原始配置文件内容',{exact:true}),raw=f.page.locator('[data-raw] summary')
    const edit=async(description:string)=>{
      await raw.click();await source.fill(JSON.stringify({...codeProfile,description},null,2));await raw.click()
    }
    const save=f.page.getByRole('button',{name:'保存到当前 Agent',exact:true}),banner=f.page.locator('[data-configuration-save-feedback]'),summary=f.page.locator('[data-save-summary]')
    await edit('first save');await save.click();await banner.getByText('保存成功',{exact:true}).waitFor()
    const resultBox=await banner.boundingBox(),buttonBox=await save.boundingBox()
    assert.ok(resultBox&&buttonBox&&resultBox.y+resultBox.height<=buttonBox.y,'the result is directly above the save actions')
    assert.equal(await f.page.evaluate(()=>(window as any).dirty),false)
    const bannerStyle=()=>banner.locator('[data-save-result-banner]').evaluate(node=>{
      const style=getComputedStyle(node)
      return {background:style.backgroundColor,edge:style.borderInlineStart,otherEdge:style.borderInlineEnd,text:style.color,
        title:getComputedStyle(node.querySelector('[data-save-result-title]')!).color,icon:getComputedStyle(node.querySelector('svg')!).color}
    })
    const light=await bannerStyle()
    assert.equal(light.title,light.text)
    assert.equal(light.edge,light.otherEdge)
    await f.page.evaluate(()=>{document.documentElement.dataset.theme='dark'})
    const dark=await bannerStyle()
    assert.notEqual(light.background,dark.background,'the result uses the active theme tokens')
    await f.page.clock.runFor(5100)
    assert.equal(await banner.isHidden(),true);await assertLocatorInnerText(summary, '✓ 已保存');assert.equal(await summary.isVisible(),true)
    await edit('second save');assert.equal(await summary.isHidden(),true)
    await save.click();await banner.getByText('保存成功',{exact:true}).waitFor();await f.page.clock.runFor(1000)
    await edit('retain failed draft');f.control.rejectSave=true;await save.click()
    await banner.getByRole('alert').filter({hasText:'配置已发生变化'}).waitFor()
    const failure=await bannerStyle()
    assert.equal(failure.background,dark.background)
    assert.equal(failure.title,dark.text)
    assert.equal(failure.edge,dark.edge)
    assert.notEqual(failure.icon,dark.icon)
    await f.page.clock.runFor(6000)
    assert.equal(await banner.isVisible(),true,'an old success timer cannot clear a later failure')
    await assertLocatorInnerText(banner.locator('[data-save-result-title]'), '保存失败')
    assert.match(await source.inputValue(),/retain failed draft/);assert.equal(await f.page.evaluate(()=>(window as any).dirty),true)
    await f.page.setViewportSize({width:420,height:1000})
    assert.equal(await f.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    await banner.getByRole('button',{name:'关闭保存结果提示',exact:true}).click()
    assert.equal(await banner.isHidden(),true);await assertLocatorInnerText(summary, '保存失败 · 草稿已保留')
    await f.page.locator('[data-tabs]').getByRole('button',{name:'Model',exact:true}).click()
    await f.page.getByText('当前范围暂无配置。',{exact:true}).waitFor()
    await f.page.locator('[data-tabs]').getByRole('button',{name:'Agent',exact:true}).click()
    await f.page.locator('[data-title]').getByText('Code',{exact:true}).waitFor()
    assert.equal(await banner.isHidden(),true);assert.equal(await summary.isHidden(),true)
    assert.match(await source.inputValue(),/retain failed draft/)
    assert.deepEqual(errors,[])
  }finally{await f.close()}
})

caseTest('A late native refresh cannot erase a failed save result', {
  category:'unit',reason:'A held native detail response finishes after a failed unchanged-content save; its obsolete rendering must not clear the error banner.',timeout:30_000,
},async()=>{
  let release!:()=>void
  const held=new Promise<void>(resolve=>{release=resolve}),f=await fixture('agent','0.38.0',held)
  try{
    await f.page.locator('[data-title]').getByText('Code',{exact:true}).waitFor()
    await f.page.waitForFunction(()=>(window as any).nativeRequests===1)
    f.control.rejectSave=true
    await f.page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    const error=f.page.getByRole('alert').filter({hasText:'配置已发生变化'})
    await error.waitFor()
    const response=f.page.waitForResponse(r=>r.request().postDataJSON()?.action==='chrys.configuration.read'&&!r.request().postDataJSON()?.readMode)
    release();await response
    await f.page.waitForFunction(() => (window as any).nativeRead)
    assert.equal(await error.isVisible(),true);assert.equal(f.control.saves,0)
  }finally{release();await f.close()}
})

caseTest('Native inventory enrichment reveals a model unavailable to the initial file reader', {
  category:'unit', reason:'A delayed native-only model inventory must replace the empty local view and read the newly discovered file through its native reader.', timeout:60_000,
},async()=>{
  let release!:()=>void
  const gate=new Promise<void>(resolve=>{release=resolve})
  const f=await fixture('model','0.38.0',gate,true)
  try {
    await f.page.getByText('当前范围暂无配置。',{exact:true}).waitFor()
    release()
    await f.page.locator('[data-title]').filter({hasText:'unicode'}).waitFor()
    assert.equal(await f.page.getByLabel('名称',{exact:true}).inputValue(),'Unicode')
    assert.ok(f.requests.some(input=>input.action==='chrys.configuration.read'&&input.key==='unicode'&&!input.readMode))
    assert.equal(f.requests.some(input=>input.action==='chrys.configuration.read'&&input.key==='unicode'&&input.readMode==='file'),false)
  }finally{release();await f.close()}
})

caseTest('Builtin Agent prompts stay protected while MCP remains editable in the shared editor', {
  category: 'unit', reason: 'The real UI locks only managed fields, rejects raw prompt changes locally and submits an MCP edit against the same builtin Agent.', timeout: 60_000,
}, async () => {
  const f = await fixture('agent', '0.38.0')
  try {
    await f.page.locator('[data-title]').filter({ hasText: 'Code' }).waitFor()
    assert.equal(await f.page.getByLabel('指令', { exact: true }).evaluate(node => (node as HTMLTextAreaElement).readOnly), true)
    await f.page.locator('[data-raw] summary').click()
    const source = f.page.getByLabel('原始配置文件内容', { exact: true })
    await source.fill(JSON.stringify({ ...codeProfile, instructions: 'Forbidden override' }, null, 2))
    await f.page.locator('[data-validation][data-invalid=true]').waitFor()
    await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await f.page.getByRole('alert').filter({ hasText: '内置模板' }).waitFor()
    assert.equal(f.control.saves, 0)
    await source.fill(JSON.stringify(codeProfile, null, 2))
    await f.page.locator('[data-tabs]').getByRole('button', { name: 'MCP', exact: true }).click()
    await f.page.locator('[data-title]').filter({ hasText: 'search' }).waitFor()
    const url = f.page.getByLabel('URL', { exact: true })
    assert.equal(await url.isDisabled(), false)
    await url.fill('https://changed.example/mcp')
    await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await f.page.locator('[data-save-result-title]').getByText('保存成功', { exact: true }).waitFor()
    assert.equal(f.control.saves, 1)
    assert.equal(await f.page.locator('[data-editor-draft]').isVisible(), false)
    const saved = JSON.parse(f.requests.find(input => input.action === 'chrys.configuration.save')!.content)
    assert.equal(saved.instructions, codeProfile.instructions)
    assert.equal(saved.tools.mcp[0].url, 'https://changed.example/mcp')
  } finally { await f.close() }
})

caseTest('Agent and MCP tabs share one editor and keep drafts, unknown fields and the original target', { category: 'unit', reason: 'Controlled browser and API fixtures exercise the common editor against the production iCode port: form and raw synchronization, draft retention across tabs, MCP ownership and target binding.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    const source = f.page.getByLabel('原始配置文件内容', { exact: true })
    await f.page.locator('[data-raw] summary').click()
    await f.page.getByLabel('仅作为子 Agent', { exact: true }).check()
    assert.equal(JSON.parse(await source.inputValue()).sub_agent_only, true)
    await source.fill(JSON.stringify({ ...JSON.parse(await source.inputValue()), instructions: 'Updated instructions' }, null, 2))
    await f.page.locator('[data-tabs]').getByRole('button', { name: 'Model', exact: true }).click()
    await f.page.getByText('当前范围暂无配置。', { exact: true }).waitFor()
    assert.equal(await source.isVisible(), false)
    assert.equal(await f.page.evaluate(() => (window as any).dirty), true)
    await f.page.locator('[data-tabs]').getByRole('button', { name: 'Agent', exact: true }).click()
    await f.page.locator('[data-title]').filter({ hasText: 'Code' }).waitFor()
    assert.equal(JSON.parse(await source.inputValue()).instructions, 'Updated instructions')
    assert.equal(await f.page.locator('[data-remove]').isVisible(), false)
    await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await f.page.locator('[data-save-result-title]').getByText('保存成功', { exact: true }).waitFor()
    const save = f.requests.find(item => item.action === 'chrys.configuration.save')!
    assert.equal(save.kind, 'agent')
    assert.equal(save.target.entry, '/test/chrys')
    const profile = JSON.parse(save.content)
    assert.equal(profile.instructions, 'Updated instructions')
    assert.equal(profile.sub_agent_only, true)
    assert.deepEqual(profile.skills, { paths: ['/existing'] })
    assert.deepEqual(profile.metadata, { keep: 'unknown fields' })
    assert.equal(await f.page.evaluate(() => (window as any).dirty), false)
    await f.page.locator('[data-tabs]').getByRole('button', { name: 'MCP', exact: true }).click()
    await f.page.locator('[data-title]').filter({ hasText: 'search' }).waitFor()
    assert.equal(await f.page.locator('[data-native]').isVisible(), false)
    assert.equal(await f.page.locator('[data-workspace]').isVisible(), true)
    assert.equal(await f.page.locator('[data-list] button').count(), 1)
    assert.equal(await f.page.getByLabel('URL', { exact: true }).inputValue(), 'https://example.test/mcp')
    assert.equal(await f.page.getByText('连接定义', { exact: true }).isVisible(), true)
    const evidence = await mkdtemp(join(tmpdir(), 'teams-agent-local-ui-evidence-'))
    try {
      await f.page.screenshot({ path: join(evidence, 'mcp-editor.png'), fullPage: true })
    } finally {
      await rm(evidence, { recursive: true, force: true })
    }
  } finally { await f.close() }
})

caseTest('Model creation runs through the shared editor and a rejected save keeps the draft', { category: 'unit', reason: 'Controlled browser fixture verifies the common creation form, native model validation, explicit conflict feedback and recovery through deliberate draft discard.', timeout: 60_000 }, async () => {
  const f = await fixture('model')
  try {
    await f.page.getByText('当前范围暂无配置。', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '＋ 添加模型', exact: true }).click()
    await f.page.getByLabel('模型名称', { exact: true }).fill('team-review')
    await f.page.locator('[data-create-fields]').getByLabel('服务商', { exact: true }).selectOption('anthropic')
    await f.page.locator('[data-create-fields]').getByLabel('模型 ID', { exact: true }).fill('claude-sonnet-4-5')
    await f.page.getByRole('button', { name: '继续配置', exact: true }).click()
    await f.page.locator('[data-model-fields]').waitFor()
    assert.equal(await f.page.locator('[data-model-field=provider]').inputValue(), 'anthropic')
    assert.equal(await f.page.evaluate(() => (window as any).dirty), true)
    await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await f.page.locator('[data-save-result-title]').getByText('保存成功', { exact: true }).waitFor()
    const save = f.requests.find(item => item.action === 'chrys.configuration.save')!
    assert.equal(save.kind, 'model')
    assert.match(save.key, /^[a-f0-9]{12}$/)
    assert.equal(parseConfiguration(save.content, 'yaml').name, 'team-review')
    assert.equal(save.expectedRevision, null)
    assert.equal(parseConfiguration(save.content, 'yaml').provider, 'anthropic')
    assert.equal(await f.page.evaluate(() => (window as any).dirty), false)
    await f.page.locator('[data-model-field=model_id]').fill('unsaved-model')
    f.control.rejectSave = true
    await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await f.page.locator('[data-save-result-title]').getByText('保存失败', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-model-field=model_id]').inputValue(), 'unsaved-model')
    assert.equal(await f.page.evaluate(() => (window as any).dirty), true)
    assert.equal(f.control.saves, 1)
    await f.page.getByRole('button', { name: '放弃修改', exact: true }).click()
    await f.page.getByText('已放弃当前修改。', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-model-field=model_id]').inputValue(), 'claude-sonnet-4-5')
    assert.equal(await f.page.evaluate(() => (window as any).dirty), false)
  } finally { await f.close() }
})

caseTest('Hook tab manages entries inside the shared editor and leaves business-managed hooks read-only', { category: 'unit', reason: 'Controlled browser fixture drives the production iCode port hook editor: entry selection, native field writes, add and remove, managed read-only and one revision-bound save.', timeout: 60_000 }, async () => {
  const f = await fixture('hook')
  try {
    await f.page.locator('[data-hook-list]').waitFor()
    assert.equal(await f.page.locator('[data-native]').isVisible(), false)
    assert.equal(await f.page.locator('[data-workspace]').isVisible(), true)
    assert.equal(await f.page.locator('[data-hook-list] button').count(), 2)
    await f.page.getByRole('button', { name: /^teams\.demo\.audit · demo 托管/ }).click()
    await f.page.getByText('触发事件：before_tool_call', { exact: true }).waitFor()
    assert.equal(await f.page.getByLabel('Hook 标识', { exact: true }).count(), 0)
    assert.equal(await f.page.getByRole('button', { name: '删除此条', exact: true }).count(), 0)
    await f.page.getByRole('button', { name: /^format/ }).click()
    await f.page.getByLabel('执行模式', { exact: true }).selectOption('blocking')
    await f.page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-content]')!.value.includes('mode: blocking'))
    await f.page.getByRole('button', { name: '＋ 添加 Hook', exact: true }).click()
    await f.page.getByLabel('Hook 标识', { exact: true }).waitFor()
    assert.equal(await f.page.getByLabel('Hook 标识', { exact: true }).inputValue(), 'hook-1')
    await f.page.getByRole('button', { name: '删除此条', exact: true }).click()
    await f.page.getByRole('button', { name: '确认删除此条 Hook', exact: true }).click()
    await f.page.getByText('选择一条 Hook 查看详情', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await f.page.locator('[data-save-result-title]').getByText('保存成功', { exact: true }).waitFor()
    const save = f.requests.find(item => item.action === 'chrys.configuration.save')!
    assert.equal(save.kind, 'hook')
    assert.equal(save.key, 'hooks-yaml')
    const parsed = parseIcodeHooks(save.content, 'yaml')
    assert.deepEqual(parsed.hooks.map(hook => hook.id), ['format', 'teams.demo.audit'])
    assert.deepEqual(parsed.settings, { keep: true })
    assert.deepEqual(parsed.hooks[0].execution, { mode: 'blocking' })
    assert.equal(f.control.saves, 1)
  } finally { await f.close() }
})

caseTest('Plugin keeps the shared layout and states its unavailable reason instead of a native window', { category: 'unit', reason: 'Controlled browser fixture proves an unavailable category reuses the common skeleton and empty state and never mounts an adapter-private editor.', timeout: 60_000 }, async () => {
  const f = await fixture('plugin')
  try {
    await f.page.getByText('当前 iCode 接口尚未提供 Plugin 管理能力', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-native]').isVisible(), false)
    assert.equal(await f.page.locator('[data-workspace]').isVisible(), true)
    assert.equal(await f.page.getByLabel('搜索配置', { exact: true }).isVisible(), true)
    await assertLocatorText(f.page.locator('[data-tabs] button[aria-pressed=true]'), 'Plugin')
    assert.equal(await f.page.locator('[data-add]').isVisible(), false)
    assert.equal(await f.page.locator('[data-editor]').isVisible(), false)
    assert.equal(await f.page.evaluate(() => (window as any).native), 0)
    await f.page.locator('[data-tabs]').getByRole('button', { name: 'Hook', exact: true }).click()
    await f.page.locator('[data-hook-list]').waitFor()
    assert.equal(await f.page.getByText('当前 iCode 接口尚未提供 Plugin 管理能力', { exact: true }).count(), 0)
    assert.equal(await f.page.evaluate(() => (window as any).native), 0)
  } finally { await f.close() }
})

caseTest('Detail-only parser fallback remains visible and clears after a recovered read', { category: 'unit', reason: 'The actual iCode port and shared editor display a fallback reported only by detail reading, without hiding the model or retaining stale warnings after refresh.' }, async () => {
  const f = await fixture('model')
  try {
    await f.page.getByText('当前范围暂无配置。', { exact: true }).waitFor()
    f.documents.set('model:ds-v4.1', { content: 'id: ds-v4.1\nname: Working\nmodel_id: example\n', revision: 'c'.repeat(64) })
    const message = 'iCode 原生解析暂不可用，已使用 Teams 读取本地配置；显示结果可能与原生解析存在差异。'
    f.control.detailIssues.push({ kind: 'settings', path: '/test/config', code: 'parser-unavailable', message })
    await f.page.getByRole('button', { name: '读取配置', exact: true }).click()
    await f.page.getByText('1 项来源问题', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-common]').getAttribute('data-query-state'), 'partial')
    assert.equal(await f.page.locator('[data-list] button').count(), 1)
    assert.equal(await f.page.getByLabel('名称', { exact: true }).inputValue(), 'Working')
    await f.page.getByText('1 项来源问题', { exact: true }).click()
    await f.page.getByText(message, { exact: true }).waitFor()
    f.control.detailIssues.length = 0
    await f.page.getByRole('button', { name: '读取配置', exact: true }).click()
    await f.page.locator('[data-common][data-query-state=ready]').waitFor()
    assert.equal(await f.page.locator('[data-source-issues]').isVisible(), false)
    assert.equal(await f.page.locator('[data-list] button').count(), 1)
  } finally { await f.close() }
})

caseTest('Source issues remain targeted while valid model files can be opened and saved', { category: 'unit', reason: 'The real shared editor and iCode port retain usable rows and a persistent per-source problem disclosure after opening and saving unrelated files.' }, async () => {
  const f = await fixture('model')
  try {
    f.documents.set('model:ds-v4.1', { content: 'id: ds-v4.1\nname: Working\nmodel_id: example\n', revision: 'c'.repeat(64) })
    f.documents.set('model:123456789e12', { content: 'id: 123456789e12\nname: Exponent\nmodel_id: example\nstream: \"false\"\n', revision: 'd'.repeat(64), model: { effective: { id: '123456789e12', name: 'Exponent', model_id: 'example', stream: false }, selectable: true } })
    f.control.failReadKey = 'ds-v4.1'
    f.control.issues.push({ kind: 'model', path: '/test/config/models/broken.yaml', code: 'invalid', message: 'broken.yaml：name 必须是非空字符串' })
    await f.page.getByRole('button', { name: '读取配置', exact: true }).click()
    await f.page.getByText('1 项来源问题', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-common]').getAttribute('data-query-state'), 'partial')
    assert.equal(await f.page.locator('[data-list] button').count(), 2)
    await f.page.getByText('1 项来源问题', { exact: true }).click()
    await f.page.getByText('broken.yaml：name 必须是非空字符串', { exact: true }).waitFor()
    await f.page.locator('[data-list] button').filter({ hasText: '123456789e12' }).click()
    assert.equal(await f.page.getByLabel('流式输出', { exact: true }).isChecked(), false)
    await f.page.locator('[data-model-field=model_id]').fill('updated')
    await f.page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await f.page.locator('[data-save-result-title]').getByText('保存成功', { exact: true }).waitFor()
    assert.equal(await f.page.locator('[data-editor-draft]').isVisible(), false)
    assert.ok(f.requests.some(input => input.action === 'chrys.configuration.save' && input.key === '123456789e12' && input.content.includes('id: 123456789e12')))
    assert.equal(await f.page.locator('[data-source-issues]').isVisible(), true)
  } finally { await f.close() }
})

async function conflictFixture(run: (f: Awaited<ReturnType<typeof fixture>>, file: string, disk: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'icode-conflict-'))
  try {
    await mkdir(join(root, 'agents'))
    const file = join(root, 'agents', 'review.yaml')
    const original = 'name: Review\ndisplay_name: 原名称\ndescription: 原描述\ninstructions: Review\n'
    const disk = original.replace('原描述','外部描述') + '# preserve\nmetadata:\n  keep: latest\n'
    await writeFile(file, original)
    const f = await fixture('agent','0.38.0',undefined,false,root)
    try {
      await f.page.locator('[data-title]').filter({hasText:'原名称'}).waitFor()
      await f.page.locator('[data-raw] summary').click()
      await f.page.getByLabel('显示名称',{exact:true}).fill('草稿名称')
      await writeFile(file, disk)
      await f.page.locator('[data-save]').click()
      await f.page.getByRole('button',{name:'填入显示名称',exact:true}).waitFor()
      await run(f,file,disk)
    } finally { await f.close() }
  } finally { await rm(root,{recursive:true,force:true}) }
}

caseTest('Agent conflict compares a native YAML draft, retains edits and saves the reviewed file exactly once', {
  category: 'unit', reason: 'External changes in an isolated native YAML file exercise the actual conflict dialog and native writer.', timeout: 30000,
}, async () => conflictFixture(async ({ page, requests, control }, file, disk) => {
  const dialog = page.locator('[data-configuration-conflict]')
  const name = dialog.getByLabel('准备保存的显示名称')
  const confirm = dialog.getByRole('button',{name:'确认并保存'})
  await assertLocatorValue(name, '原名称')
  await assertLocatorValue(dialog.getByLabel('准备保存的描述'), '外部描述')
  await assertLocatorDisabled(confirm)
  await dialog.getByLabel('填入显示名称').click()
  await assertLocatorValue(name, '草稿名称')
  await dialog.getByLabel('还原显示名称').click()
  await assertLocatorDisabled(confirm)
  await name.fill('核对后的名称')
  await dialog.getByText('稍后处理').click()
  await assertLocatorHidden(dialog)
  assert.equal(await readFile(file, 'utf8'), disk)
  await page.getByRole('button',{name:'继续核对'}).click()
  await assertLocatorValue(name, '核对后的名称')
  control.rejectSave = true
  await confirm.click()
  await assertLocatorVisible(dialog.getByText('重试保存'))
  await assertLocatorValue(name, '核对后的名称')
  assert.equal(await readFile(file,'utf8'), disk)
  control.rejectSave = false
  await dialog.getByText('重试保存').click()
  await assertLocatorHidden(dialog)
  await assertLocatorInnerText(page.locator('[data-title]'), /核对后的名称/)
  await assertLocatorInnerText(page.locator('[data-list]'), /核对后的名称/)
  const saved = await readFile(file,'utf8')
  for (const part of ['# preserve','keep: latest','外部描述','核对后的名称']) assert.ok(saved.includes(part))
  assert.equal(requests.filter(c=>c.action==='chrys.configuration.save').length,3)
  assert.equal(await page.evaluate(()=>(window as any).dirty),false)
}))

caseTest('A second file change rejects the stale review and offers the last edit on narrow screens', {
  category:'unit', reason:'Revalidate the revision after another external edit and exercise explicit discard and read failure.', timeout:30000,
}, async()=>conflictFixture(async({page,control},file,disk)=>{
  const dialog=page.locator('[data-configuration-conflict]')
  await page.setViewportSize({width:390,height:740})
  await dialog.getByLabel('准备保存的显示名称').fill('核对期间修改')
  const next=disk.replace('外部描述','第二次外部修改')
  await writeFile(file,next)
  await dialog.getByText('确认并保存').click()
  await dialog.getByRole('button',{name:'重新对比',exact:true}).click()
  await assertLocatorValue(dialog.getByLabel('上次核对的显示名称'),'核对期间修改')
  await assertLocatorValue(dialog.getByLabel('准备保存的描述'),'第二次外部修改')
  assert.equal(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth),true)
  await page.keyboard.press('Escape')
  await assertLocatorHidden(dialog)
  await page.getByLabel('显示名称',{exact:true}).fill('暂停后补充的新名称')
  control.failReadKey='Review'
  await page.getByRole('button',{name:'继续核对'}).click()
  await assertLocatorVisible(dialog.getByRole('button',{name:'重新读取',exact:true}))
  control.failReadKey=''
  await dialog.getByRole('button',{name:'重新读取',exact:true}).click()
  await assertLocatorValue(dialog.getByLabel('上次核对的显示名称'),'核对期间修改')
  await assertLocatorValue(dialog.getByLabel('我的草稿的显示名称',{exact:true}),'暂停后补充的新名称')
  await dialog.getByRole('button',{name:'填入我的草稿的显示名称',exact:true}).click()
  await assertLocatorValue(dialog.getByLabel('准备保存的显示名称'),'暂停后补充的新名称')
  await dialog.getByRole('button',{name:'填入显示名称',exact:true}).click()
  await assertLocatorValue(dialog.getByLabel('准备保存的显示名称'),'核对期间修改')
  await dialog.getByText('稍后处理').click()
  await page.locator('[data-discard]').click()
  await page.getByText('放弃并重新读取',{exact:true}).click()
  await assertLocatorValue(page.getByLabel('原始配置文件内容',{exact:true}),next)
  assert.equal(await readFile(file,'utf8'),next)
}))

caseTest('Mixed Agent edits cannot silently drop an unsupported setting or overwrite the external file', {
  category: 'unit', reason: 'A user who resumes a paused review after editing raw YAML must retain the complete draft when only some fields can be compared.', timeout: 30000,
}, async () => conflictFixture(async ({ page, requests }, file, disk) => {
  const dialog = page.locator('[data-configuration-conflict]')
  await dialog.getByText('稍后处理').click()
  const raw = page.getByLabel('原始配置文件内容', { exact: true })
  const mixed = (await raw.inputValue()).trimEnd() + '\nmetadata:\n  local: local-only\n'
  await raw.fill(mixed)
  await page.getByRole('button', { name: '继续核对' }).click()
  await assertLocatorVisible(dialog.getByText('复制草稿', { exact: true }))
  await assertLocatorHidden(dialog.locator('textarea'))
  await assertLocatorHidden(dialog.getByText('local-only', { exact: false }))
  await dialog.getByText('稍后处理').click()
  await page.locator('[data-discard]').click()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await assertLocatorValue(raw, mixed)
  await assertLocatorVisible(page.getByRole('button', { name: '继续核对' }))
  assert.equal(requests.filter(c => c.action === 'chrys.configuration.save').length, 1)
  assert.equal(await readFile(file, 'utf8'), disk)
}))

caseTest('A lost Agent conflict reply is recognized from the original operation without retrying the write', {
  category: 'unit', reason: 'The save journal and UI transport must retain precommit conflict information even when the direct response is lost.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-conflict-operation-'))
  const journal = new ConfigurationOperations(join(root, 'operations'))
  try {
    await mkdir(join(root, 'agents'))
    const file = join(root, 'agents', 'review.yaml')
    const content = 'name: Review\ndisplay_name: Original\ninstructions: Review\n'
    await writeFile(file, content)
    const [agent] = await nativeAgents(root)
    await writeFile(file, content.replace('Original', 'External'))
    const source = { builtinDirectory: join(root, 'builtins'), protectedPrompts: false }
    await mkdir(source.builtinDirectory)
    const command = { action: 'chrys.configuration.save', kind: 'agent', key: 'Review', expectedRevision: agent.revision,
      target: { entry: process.execPath, target: process.execPath, configRoot: root, version: '0.38.0' }, content: content.replace('Original', 'Draft') } as const
    const target = { tool:'icode', instance:'test', configRoot:root, scope:'user' as const }
    let writes = 0, operationId = ''
    const invoke = async () => {
      writes++
      return chrysConfiguration(command, {}, undefined, undefined, source)
    }
    const request = configurationTransport(async <T>(input: Record<string,unknown>) => {
      if (input.action === 'configuration.operation.target') return { scope: [file] } as T
      const id = String(input.operationId)
      if (input.action === 'configuration.operation') return await journal.status(id, 'icode', invoke, true) as T
      operationId = id
      return await journal.save({ operationId:id, adapterId:'icode', command }, target, 'agent', configurationSaveRead(command)!, invoke)
        .catch(() => { throw new Error('reply lost') }) as T
    }, 'icode')
    await assert.rejects(request(command), error => isConfigurationSaveRejectedError(error) && error.conflict)
    assert.deepEqual(await checkConfigurationSave(request, operationId), { state: 'failed', reason: 'revision-conflict' })
    assert.equal(writes, 1)
    assert.equal(await readFile(file,'utf8'), content.replace('Original', 'External'))
  } finally { await journal.close(); await rm(root,{recursive:true,force:true}) }
})
