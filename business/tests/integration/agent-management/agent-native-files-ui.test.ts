// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorInnerText, assertLocatorInnerTextContains } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import type { AgentFileDocument } from '@icode-teams/internal-agent-adapter-ui/agent-file-contract'
import { savedConfiguration } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

caseTest('Native Agent editor retains one draft across key controls, invalid source, file tabs and rejected saves', { category: 'unit', reason: 'Browser fixture verifies editable native role files share controls, preserve drafts across related registration files and retain invalid or conflicted content.', timeout: 30_000 }, async () => {
  const target = { tool: 'codex', id: '12345678-1234-1234-1234-123456789abc' }
  let allowSave = false
  const docs: Record<string, AgentFileDocument> = {
    role: { key: 'role', path: '/fixture/agents/reviewer.toml', label: '角色 TOML', content: '# kept\nmodel = "original"\nmodel_reasoning_effort = "custom-effort"\nfuture_field = "kept"\n', revision: 'a'.repeat(64), format: 'toml', scope: 'role', role: 'reviewer', dialect: 'codex' },
    settings: { key: 'settings', path: '/fixture/config.toml', label: 'Agent 注册段', content: '[agents]\nenabled = true\n[agents.reviewer]\nconfig_file = "agents/reviewer.toml"\n', revision: 'b'.repeat(64), format: 'toml', scope: 'roles', dialect: 'codex' },
  }
  const compiled = await build({ stdin: { contents: `import {mountAgentFiles} from './packages/internal-agent-adapter-ui/src/agent-files.ts';import {mountCodexAgentFields} from './business/domain/agent-adapter-codex/src/client/ui/index.ts';import {validateAgentFile} from '@icode-teams/internal-agent-adapter-ui/agent-file-parse';window.historyQueries=0;window.loadingQueries=0;const mounted=mountAgentFiles(document.querySelector('main'),{signal:new AbortController().signal,setDirty:dirty=>document.body.dataset.dirty=String(dirty)},()=>(${JSON.stringify(target)}),{settingsLabel:'多智能体设置',validate:validateAgentFile,mountFields:mountCodexAgentFields,latestOperation:async()=>{window.historyQueries++;throw Error('unexpected history lookup')},operation:async()=>{window.loadingQueries++;throw Error('unexpected loading query')},request:async command=>{const response=await fetch('/fixture/native',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(command)});const value=await response.json();if(!response.ok)throw new Error(value.error);return value.result}});mounted.activate()`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"fixture"' } })
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js') { response.setHeader('content-type', 'text/javascript'); response.end(compiled.outputFiles[0].text); return }
    if (request.method === 'POST') {
      let raw = ''; for await (const chunk of request) raw += chunk
      const command = JSON.parse(raw); response.setHeader('content-type', 'application/json')
      if (command.action === 'agent.files.save') {
        if (!allowSave) { response.statusCode = 409; response.end(JSON.stringify({ error: 'Native file changed; current draft retained' })); return }
        docs[command.key] = { ...docs[command.key], content: command.content, revision: 'c'.repeat(64), change: { ...savedConfiguration({tool:'codex',instance:target.id,scope:'user'},'agent','c'.repeat(64)), phase:'checking' } }
        response.end(JSON.stringify({result:{saved:true,document:docs[command.key]}}));return
      }
      response.end(JSON.stringify({ result: command.action === 'agent.files.read' ? { document: docs[command.key] } : { inventory: { target, root: '/fixture', version: '0.155.1', settings: 'settings', roles: [{ key: 'reviewer', name: 'reviewer', description: 'Reviews code', mode: 'subagent', builtin: false, files: ['role', 'settings'] }] } } })); return
    }
    response.setHeader('content-type', 'text/html'); response.end(`<style>${uiCss}</style><div class="framework-root"><main></main></div><script type="module" src="/app.js"></script>`)
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.clock.install()
  try {
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    await page.getByRole('button', { name: 'reviewer · 自定义', exact: false }).click()
    const source = page.getByLabel('原生配置文件内容', { exact: true })
    const layout = await page.evaluate(() => { const sidebar=document.querySelector('[data-local-sidebar]')!.getBoundingClientRect(),editor=document.querySelector('[data-local-editor]')!.getBoundingClientRect(),source=document.querySelector('[data-agent-content]')!.getBoundingClientRect(); return {split:editor.x>sidebar.x+sidebar.width,fill:source.width>500,roleWidth:document.querySelector('[data-agent-roles] button')!.getBoundingClientRect().width} })
    assert.equal(layout.split,true);assert.equal(layout.fill,true);assert.equal(layout.roleWidth>200,true)
    await page.setViewportSize({width:420,height:800})
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    await page.setViewportSize({width:1280,height:720})
    assert.equal(await page.getByLabel('推理强度', { exact: true }).inputValue(), 'custom-effort')
    await page.getByLabel('模型', { exact: true }).fill('changed'); await page.getByLabel('模型', { exact: true }).blur()
    assert.equal((await source.inputValue()).includes('model = "changed"'), true)
    assert.equal((await source.inputValue()).includes('future_field = "kept"'), true)
    await source.fill('invalid = [')
    assert.equal(await page.locator('[data-agent-validation]').getAttribute('data-invalid'),'true')
    await assertLocatorInnerTextContains(page.locator('[data-agent-validation]'), '配置错误')
    assert.equal(await page.getByLabel('模型', { exact: true }).count(), 0)
    await page.getByRole('button', { name: '切换相关原生文件', exact: true }).click()
    await page.getByRole('button', { name: '切换相关原生文件', exact: true }).click()
    assert.equal(await source.inputValue(), 'invalid = [')
    await page.getByRole('button', { name: '放弃修改', exact: true }).click()
    assert.equal(await source.inputValue(), docs.role.content)
    await assertLocatorInnerText(page.locator('[data-agent-validation]'), '')
    await source.fill(docs.role.content.replace('original', 'draft-before-conflict'))
    await page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await page.getByRole('alert').filter({hasText:'配置已发生变化'}).waitFor()
    assert.equal((await source.inputValue()).includes('draft-before-conflict'), true)
    assert.equal(await page.locator('body').getAttribute('data-dirty'), 'true')
    allowSave = true
    await page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await page.locator('[data-save-result-title]').getByText('保存成功',{exact:true}).waitFor()
    await page.locator('[data-save-result-message]').filter({hasText:'重新打开会话或重启 Agent'}).waitFor()
    await page.clock.runFor(600)
    assert.equal(await page.evaluate('window.historyQueries'), 0)
    assert.equal(await page.evaluate('window.loadingQueries'), 0)
    assert.equal(await page.locator('body').getAttribute('data-dirty'), 'false')
    assert.equal(docs.role.content, await source.inputValue())
    await page.clock.runFor(5000)
    await assertLocatorInnerText(page.locator('[data-agent-feedback]'), '')
    assert.equal(await page.locator('[data-configuration-save-feedback]').isHidden(), true)
    await assertLocatorInnerText(page.locator('[data-save-summary]'), '✓ 已保存')
  } finally { await browser.close(); server.close(); await once(server, 'close') }
})
