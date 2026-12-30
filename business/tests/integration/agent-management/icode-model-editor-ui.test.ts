// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { load } from 'js-yaml'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'

async function fixture() {
  const initial = '# Keep\nid: sample\nname: Sample\nmodel_id: example\napi_key: "***"\nchat_options: \'{"temperature":0.2,"store":true,"extra_body":{"keep":[1,true]}}\'\n'
  const compiled = await build({ stdin: { contents: `import {mountModelFields} from './business/domain/agent-adapter-icode/src/client/ui/model-editor.ts';import {parseModel,validateModel,modelDiff} from '@icode-teams/internal-agent-domain/chrys-model';const content=document.querySelector('textarea');content.value=${JSON.stringify(initial)};const fields=document.querySelector('main');const feedback=document.querySelector('[role=status]');const diff=document.querySelector('pre');function render(){mountModelFields(fields,{content:()=>content.value,changed:value=>{content.value=value;diff.textContent=modelDiff(${JSON.stringify(initial)},value)},error:message=>feedback.textContent=message,signal:new AbortController().signal})}content.addEventListener('input',render);document.querySelector('button[data-save]').onclick=()=>{try{validateModel(parseModel(content.value));feedback.textContent='可以保存'}catch(error){feedback.textContent=error.message}};render();`, resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser' })
  const server = createServer((request, response) => {
    if (request.url === '/app.js') { response.setHeader('content-type', 'text/javascript'); response.end(compiled.outputFiles[0].text); return }
    response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(`<style>${uiCss}body{padding:24px}main{max-width:1100px}textarea{width:100%;height:150px}</style><main></main><textarea aria-label="原生文件"></textarea><button data-save>检查保存</button><p role="status"></p><pre></pre><script type="module" src="/app.js"></script>`)
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  page.setDefaultTimeout(5000)
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
  await page.getByLabel('名称', { exact: true }).waitFor()
  return { page, initial, close: async () => { await browser.close(); server.close(); await once(server, 'close') } }
}

caseTest('Model editor preserves native string identities that resemble YAML numbers', { category: 'unit', reason: 'The browser uses the same native scalar rules as configuration reads and saves, so an iCode-generated ID remains editable without converting its original bytes.', timeout: 30_000 }, async () => {
  const f = await fixture()
  try {
    for (const [id, name] of [['123456789e12', '1e3'], ['012345678909', 'y']]) {
      await f.page.getByLabel('原生文件', { exact: true }).fill(`# Keep\nid: ${id}\nname: ${name}\nmodel_id: example\n`)
      assert.equal(await f.page.getByLabel('名称', { exact: true }).inputValue(), name)
      await f.page.getByLabel('模型 ID', { exact: true }).fill('updated')
      await f.page.getByRole('button', { name: '检查保存', exact: true }).click()
      await f.page.getByText('可以保存', { exact: true }).waitFor()
      const draft = await f.page.getByLabel('原生文件', { exact: true }).inputValue()
      assert.ok(draft.includes(`id: ${id}\n`))
      assert.ok(draft.includes(`name: ${name}\n`))
    }
  } finally { await f.close() }
})

caseTest('Model controls and JSON rows share a native draft without changing unrelated options', { category: 'unit', reason: 'Browser fixture exercises typed Chat options, header rows, provider-specific controls and bidirectional native editing.', timeout: 30_000 }, async () => {
  const f = await fixture()
  try {
    assert.equal(await f.page.getByLabel('流式输出', { exact: true }).isChecked(), true)
    assert.equal(await f.page.getByLabel('流式输出', { exact: true }).evaluate(element => getComputedStyle(element).height), '28px')
    assert.equal((await f.page.getByLabel('流式输出', { exact: true }).evaluate(element => getComputedStyle(element, '::after').boxShadow)).includes('inset'), true)
    assert.equal(await f.page.getByLabel('服务商', { exact: true }).evaluate(element => getComputedStyle(element).minHeight), '34px')
    await f.page.getByLabel('检查流式结束原因', { exact: true }).check()
    await f.page.getByLabel('思考块处理', { exact: true }).selectOption('drop_block')
    await f.page.getByLabel('自动交错思考', { exact: true }).uncheck()
    const latest = load(await f.page.getByLabel('原生文件', { exact: true }).inputValue()) as Record<string, unknown>
    assert.equal(latest.stream_requires_finish_reason, true)
    assert.equal(latest.thinking_block_binding, 'drop_block')
    assert.equal(latest.auto_interleaved_thinking, false)
    await f.page.getByLabel('服务商', { exact: true }).selectOption('anthropic')
    assert.equal(await f.page.getByLabel('API 样式', { exact: true }).isEnabled(), false)
    await f.page.getByLabel('服务商', { exact: true }).selectOption('openai')
    assert.equal(await f.page.getByLabel('API 样式', { exact: true }).isEnabled(), true)
    await f.page.getByLabel('API 样式', { exact: true }).selectOption('responses')
    await f.page.getByText('Responses store 模式', { exact: false }).waitFor()
    await f.page.getByLabel('最大输出词元', { exact: true }).fill('16000')
    await f.page.getByLabel('Chat 选项 1 值', { exact: true }).fill('0.8')
    await f.page.getByRole('button', { name: '添加额外请求头', exact: true }).click()
    await f.page.getByLabel('额外请求头 1 名称', { exact: true }).fill('X-Client')
    await f.page.getByLabel('额外请求头 1 值', { exact: true }).fill('teams')
    await f.page.getByRole('button', { name: '检查保存', exact: true }).click()
    await f.page.getByText('可以保存', { exact: true }).waitFor()
    const profile = load(await f.page.getByLabel('原生文件', { exact: true }).inputValue()) as Record<string, unknown>
    assert.equal(profile.max_output_tokens, 16000)
    assert.equal(JSON.parse(profile.chat_options as string).temperature, 0.8)
    assert.deepEqual(JSON.parse(profile.chat_options as string).extra_body.keep, [1, true])
    assert.equal(JSON.parse(profile.http_headers as string)['X-Client'], 'teams')
    await f.page.getByLabel('原生文件', { exact: true }).fill(f.initial.replace('model_id: example', 'model_id: updated'))
    assert.equal(await f.page.getByLabel('模型 ID', { exact: true }).inputValue(), 'updated')
    await f.page.getByLabel('原生文件', { exact: true }).fill('invalid: [')
    assert.equal(await f.page.getByLabel('模型 ID', { exact: true }).count(), 0)
    await f.page.getByText('原生配置格式无效', { exact: false }).waitFor()
  } finally { await f.close() }
})

caseTest('Model rows refuse duplicate keys, protected options and invalid JSON without leaking diff credentials', { category: 'unit', reason: 'Browser fixture verifies incomplete row state cannot save a valid-looking stale draft and diff output omits literal keys.', timeout: 30_000 }, async () => {
  const f = await fixture()
  try {
    await f.page.getByLabel('API 密钥', { exact: true }).fill('new-test-secret')
    await f.page.getByRole('button', { name: '添加额外请求头', exact: true }).click()
    await f.page.getByLabel('额外请求头 1 名称', { exact: true }).fill('Authorization')
    assert.equal(await f.page.getByLabel('额外请求头 1 值', { exact: true }).getAttribute('type'), 'password')
    await f.page.getByLabel('额外请求头 1 值', { exact: true }).fill('header-test-secret')
    await f.page.getByRole('button', { name: '添加Chat 选项', exact: true }).click()
    await f.page.getByLabel('Chat 选项 4 名称', { exact: true }).fill('temperature')
    await f.page.getByLabel('Chat 选项 4 值', { exact: true }).fill('0.1')
    await f.page.getByRole('button', { name: '检查保存', exact: true }).click()
    await f.page.getByText('chat_options 必须是有效', { exact: false }).waitFor()
    assert.equal((await f.page.locator('pre').textContent())!.includes('new-test-secret'), false)
    await f.page.getByLabel('Chat 选项 4 名称', { exact: true }).fill('messages')
    await f.page.getByLabel('Chat 选项 4 类型', { exact: true }).selectOption('json')
    await f.page.getByLabel('Chat 选项 4 值', { exact: true }).fill('[]')
    await f.page.getByRole('button', { name: '检查保存', exact: true }).click()
    await f.page.getByText('Chat 选项包含受保护字段', { exact: false }).waitFor()
    await f.page.getByRole('button', { name: '删除Chat 选项第 4 行', exact: true }).click()
    await f.page.getByRole('button', { name: '检查保存', exact: true }).click()
    await f.page.getByText('可以保存', { exact: true }).waitFor()
    assert.equal((await f.page.locator('pre').textContent())!.includes('new-test-secret'), false)
    assert.equal(await f.page.getByLabel('API 密钥', { exact: true }).getAttribute('type'), 'password')
    await f.page.getByRole('button', { name: '添加Chat 选项', exact: true }).click()
    await f.page.getByLabel('Chat 选项 4 名称', { exact: true }).fill('__proto__')
    await f.page.getByLabel('Chat 选项 4 类型', { exact: true }).selectOption('json')
    await f.page.getByLabel('Chat 选项 4 值', { exact: true }).fill('{"keep":true}')
    await f.page.getByRole('button', { name: '检查保存', exact: true }).click()
    const profile = load(await f.page.getByLabel('原生文件', { exact: true }).inputValue()) as Record<string, unknown>
    assert.equal(Object.hasOwn(JSON.parse(profile.chat_options as string), '__proto__'), true)
    assert.deepEqual(JSON.parse(profile.chat_options as string).__proto__, { keep: true })
  } finally { await f.close() }
})
