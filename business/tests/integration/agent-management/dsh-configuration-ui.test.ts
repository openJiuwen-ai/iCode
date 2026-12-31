// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createServer } from 'node:http'
import { once } from 'node:events'
import { build } from 'esbuild'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import {
  launchTestBrowser, type TestBrowser, assertLocatorCount, assertLocatorHidden, assertLocatorInnerText, assertLocatorVisible,
} from '../../../../engineering/testing/browser.js'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'
import { probeDsh } from '../../../domain/agent-adapter-dsh/src/client/runtime.js'
import type { AgentCategorySummary } from '@icode-teams/plugin-sdk/foundation/agent-runtime/ui-contract'

caseTest('DSH adoption UI surfaces probe errors and exposes healthy installations after refresh', {
  category: 'unit',
  reason: 'Real browser bundle of agent-adapter-dsh UI verifies missing-entry reporting, unhealthy blocking and healthy attachment choice after explicit environment refresh.',
  timeout: 30_000,
}, async () => {
  const missing = await probeDsh({ PATH: '' })
  const compiled = await build({
    stdin: {
      contents: `
        import { createAgentUi } from './business/domain/agent-adapter-dsh/src/client/ui/index.ts';
        const missing = ${JSON.stringify(missing)};
        let mode = 'missing';
        window.useMode = value => { mode = value };
        window.requests = [];
        const remote = location.search.includes('linux');
        let info;
        const ctx = {
          signal: new AbortController().signal,
          ...(remote ? {
            refreshEnvironment: async () => { window.requests.push({action:'environment.refresh'}) },
            remoteProbe: () => info,
            lookupCompleted: () => window.requests.push({action:'completed'}),
          } : {}),
          setDirty() {},
          changed() {},
          terminal: async () => ({ context: { cwd: '/fixture', terminals: [] } }),
          call: async command => {
            window.requests.push(command);
            if (command.action === 'attachment.list') return { removed: [], legacyRemoved: true, attached: [] };
            if (command.action === 'entry.inspect') return {entry:command.entry, version:'0.2.3', proof:'only-after-confirmation'};
            if (command.action === 'adapter.probe') {
              if(remote) info = mode === 'missing' ? {state:'failed',failure:'timeout',manual:true,issue:'未找到可执行文件。',directories:['~/private/bin']} : {state:'ready'};
              if (mode === 'missing') return { ...missing, environment: { canRefresh: true } };
              if (mode === 'broken') return { entry: '/fixture/dsh', provider: { detected: true, health: 'critical', lastError: 'DeepSeek Harness 启动失败：fixture broken' }, environment: { canRefresh: true } };
              return { entry: '/fixture/dsh', provider: { detected: true, health: 'healthy', version: '0.2.3-alpha.3' }, environment: { canRefresh: true } };
            }
            throw new Error('Unexpected command: ' + command.action);
          },
        };
        const adapter = createAgentUi(ctx);
        adapter.mountAdoption(document.querySelector('main'), ctx, () => {});
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    define: { BUNDLE_VERSION: '"test"' },
  })
  const server = createServer((req, res) => {
    if (req.url === '/app.js') {
      res.setHeader('content-type', 'text/javascript')
      res.end(compiled.outputFiles[0]!.text)
    } else {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<style>${uiCss}</style><main></main><script type="module" src="/app.js"></script>`)
    }
  })
  let browser: TestBrowser | undefined
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    browser = await launchTestBrowser()
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
    const alert = page.getByRole('alert')
    const refresh = page.getByRole('button', { name: '重新查找', exact: true })
    await alert.waitFor()
    assert.ok(missing.provider.lastError)
    await assertLocatorInnerText(alert, missing.provider.lastError)

    await page.evaluate(() => (window as unknown as { useMode(m: string): void }).useMode('broken'))
    await refresh.click()
    await alert.filter({ hasText: 'fixture broken' }).waitFor()
    assert.equal(await page.locator('[data-attachment-row]').count(), 0)

    await page.evaluate(() => (window as unknown as { useMode(m: string): void }).useMode('healthy'))
    await refresh.click()
    await page.getByRole('button', { name: '接入 Teams · DeepSeek Harness · /fixture/dsh', exact: true }).waitFor()
    assert.equal(await alert.count(), 0)
    await assertLocatorCount(page.getByText('查看诊断'), 0)
    await page.goto(page.url() + '?linux')
    await alert.filter({ hasText: '未能读取完整的远端环境' }).waitFor()
    await assertLocatorVisible(page.getByText('查找远端安装', { exact: true }))
    const input = page.getByLabel('Linux 程序路径')
    await assertLocatorHidden(input)
    await page.getByText('手动指定路径', { exact: true }).click()
    await assertLocatorVisible(input)
    await assertLocatorHidden(page.getByText(/Shell 初始化超时/))
    await page.getByText('查看诊断', { exact: true }).click()
    await page.getByText(/Shell 初始化超时/).waitFor()
    await assertLocatorHidden(page.getByText('~/private/bin'))
    await input.fill('/fixture/dsh')
    await page.getByRole('button', { name: '检查路径' }).click()
    await page.getByText('检查通过 · 0.2.3').waitFor()
    await input.fill('/fixture/second/dsh')
    await assertLocatorHidden(page.getByRole('button', { name: '接入 Teams', exact: true }))
    await page.evaluate(() => (window as unknown as { useMode(m: string): void }).useMode('healthy'))
    await refresh.click()
    await page.getByRole('button', { name: '接入 Teams · DeepSeek Harness · /fixture/dsh' }).waitFor()
    await assertLocatorCount(page.getByText('查看诊断'), 0)
    const requests = await page.evaluate(() => (window as unknown as { requests: Array<{ action: string; refreshEnvironment?: boolean }> }).requests)
    assert.deepEqual(requests.filter(item => item.action !== 'attachment.list').map(item => item.action),
      ['adapter.probe', 'environment.refresh', 'entry.inspect', 'environment.refresh', 'adapter.probe', 'completed'])
    assert.ok(requests.every(item => !item.refreshEnvironment))
  } finally {
    await browser?.close()
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

caseTest('DSH configuration UI renders shared Model/Skill/MCP editor and read-only Agent/Hook/Plugin views', {
  category: 'unit',
  reason: 'Real browser bundle mounts mountConfigurationEditor with dshConfigurationPort and mountDshConfiguration across all 6 categories, verifying summary counts, MCP creation/edit/save, read-only Hook diagnostics and unverified version read-only lock.',
  timeout: 30_000,
}, async () => {
  const compiled = await build({
    stdin: {
      contents: `
        import { createAgentUi } from './business/domain/agent-adapter-dsh/src/client/ui/index.ts';
        import { mountConfigurationEditor } from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
        const unverified = location.search.includes('unverified');
        const version = unverified ? '0.2.1' : '0.2.3-alpha.3';
        let homeYaml = '- insert:\\n    - id: preset-review\\n      name: "@deepseek-ai/dsh-agent-preset"\\n      config:\\n        name: review\\n';
        let revision = 'a'.repeat(64);
        window.saves = [];
        const configuration = () => ({
          binding: 'b1',
          root: '/fixture/.dsh',
          agentsHome: '/fixture/.agents',
          version,
          readOnly: unverified,
          readOnlyReason: unverified ? '版本未验证' : undefined,
          profiles: ['web'],
          files: [
            { key: 'home:cordis.patch.yml', label: 'Home 全局补丁 (cordis.patch.yml)', path: '/fixture/.dsh/cordis.patch.yml', category: 'mcp', layer: 'home', readOnly: unverified, readOnlyReason: unverified ? '版本未验证' : undefined },
            { key: 'home:cordis.patch.yml', label: 'Home 全局补丁 (cordis.patch.yml)', path: '/fixture/.dsh/cordis.patch.yml', category: 'model', layer: 'home', readOnly: unverified, readOnlyReason: unverified ? '版本未验证' : undefined },
            { key: 'home:cordis.patch.yml', label: 'Home 全局补丁 (cordis.patch.yml)', path: '/fixture/.dsh/cordis.patch.yml', category: 'agent', layer: 'home', readOnly: true, readOnlyReason: '只读' },
            { key: 'home:package.json', label: 'Home 扩展依赖 (package.json)', path: '/fixture/.dsh/package.json', category: 'plugin', layer: 'plugin', readOnly: true, readOnlyReason: '只读' },
          ],
          resources: {
            agent: [{ id: 'home:cordis.patch.yml/preset/review', name: 'review', description: 'Agent Preset', scope: 'Home 全局层', path: '/fixture/.dsh/cordis.patch.yml', key: 'home:cordis.patch.yml', readOnly: true }],
            model: [],
            skill: [{ id: 'skill:shared:demo', name: 'demo-skill', description: 'Shared Skill', scope: '跨 Agent 共享目录', path: '/fixture/.agents/skills/demo-skill/SKILL.md', key: 'skill:shared:demo', readOnly: true }],
            mcp: [],
            hook: [],
            plugin: [{ id: 'plugin:bundle:web', name: '@deepseek-ai/dsh-bundle-web', description: 'Bundle 声明', scope: 'Home package.json', path: '/fixture/.dsh/package.json', key: 'home:package.json', readOnly: true }],
          },
          hooks: [{ id: 'h1', name: 'claude-code Hook 桥接', event: 'claude-code.bridge', action: '@deepseek-ai/dsh-hooks-claude-code', source: '/fixture/.dsh/cordis.patch.yml', state: '配置启用', details: {} }],
          diagnostics: [],
        });
        const ctx = {
          signal: new AbortController().signal,
          setDirty(v) { document.body.dataset.dirty = String(v); },
          changed() {},
          terminal: async () => ({ context: { cwd: '/fixture', terminals: [], mode: 'local' } }),
          call: async command => {
            if (command.action === 'attachment.list') return { removed: [], legacyRemoved: false, attached: [] };
            if (command.action === 'adapter.probe') return { provider: { detected: true, health: 'healthy', version }, entry: '/fixture/dsh' };
            if (command.action === 'configuration.list') return { configuration: configuration() };
            if (command.action === 'configuration.read') {
              if (command.key === 'skill:shared:demo') return { document: { key: command.key, path: '/fixture/.agents/skills/demo-skill/SKILL.md', label: 'demo-skill', content: '---\\nname: demo-skill\\n---\\n# Demo\\n', revision, format: 'markdown', layer: 'skill', readOnly: true, readOnlyReason: '只读' } };
              if (command.key === 'home:package.json') return { document: { key: command.key, path: '/fixture/.dsh/package.json', label: 'Home 扩展依赖 (package.json)', content: '{"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-bundle-web"]}}}', revision, format: 'json', layer: 'plugin', readOnly: true, readOnlyReason: '只读' } };
              return { document: { key: 'home:cordis.patch.yml', path: '/fixture/.dsh/cordis.patch.yml', label: 'Home 全局补丁 (cordis.patch.yml)', content: homeYaml, revision, format: 'yaml', layer: 'home', readOnly: unverified, readOnlyReason: unverified ? '版本未验证' : undefined } };
            }
            if (command.action === 'configuration.save') {
              window.saves.push(command);
              homeYaml = command.content;
              revision = 'b'.repeat(64);
              return { saved: true, document: { key: 'home:cordis.patch.yml', path: '/fixture/.dsh/cordis.patch.yml', label: 'Home 全局补丁 (cordis.patch.yml)', content: homeYaml, revision, format: 'yaml', layer: 'home' } };
            }
            throw new Error('Unexpected: ' + command.action);
          },
        };
        const [instance] = await createAgentUi(ctx).loadInstances();
        await instance.refreshSummary?.(() => {});
        window.overview = instance.categories;
        const controller = mountConfigurationEditor(document.querySelector('main'), ctx, instance.configurationPort, (el, m) => instance.mountConfiguration(el, m));
        controller.selectCategory('agent');
        controller.activate();
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    define: { BUNDLE_VERSION: '"test"' },
  })
  const server = createServer((req, res) => {
    if (req.url === '/app.js') {
      res.setHeader('content-type', 'text/javascript')
      res.end(compiled.outputFiles[0]!.text)
    } else {
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.end(`<style>${uiCss}main{height:1000px}</style><main></main><script type="module" src="/app.js"></script>`)
    }
  })
  let browser: TestBrowser | undefined
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    browser = await launchTestBrowser()
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
    page.setDefaultTimeout(5000)
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

    await page.goto(baseUrl)
    const tab = (name: string) => page.getByRole('button', { name, exact: true }).filter({ visible: true })

    const overview = await page.evaluate(() => (window as unknown as { overview: AgentCategorySummary[] }).overview)
    assert.equal(overview.find(c => c.category === 'agent')?.count, 1)
    assert.equal(overview.find(c => c.category === 'skill')?.count, 1)
    assert.equal(overview.find(c => c.category === 'hook')?.count, 1)
    assert.equal(overview.find(c => c.category === 'plugin')?.count, 1)
    assert.equal(overview.some(c => c.readOnlyReason), false)

    await page.getByLabel('DeepSeek Harness 原生配置文件内容', { exact: true }).waitFor()
    assert.equal(await page.getByLabel('DeepSeek Harness 原生配置文件内容', { exact: true }).isEditable(), false)

    await tab('Hook').click()
    await page.getByRole('heading', { name: 'claude-code Hook 桥接', exact: true }).waitFor()

    await tab('Plugin').click()
    await page.getByText('@deepseek-ai/dsh-bundle-web', { exact: false }).waitFor()

    await tab('Skill').click()
    await page.getByRole('heading', { name: 'demo-skill', exact: true }).waitFor()

    await tab('MCP').click()
    await page.locator('[data-add]').click()
    await page.locator('[data-key]').fill('fixture-mcp')
    await page.locator('[data-create-submit]').click()
    await page.getByRole('button', { name: '保存到当前 Agent', exact: true }).click()
    await page.waitForFunction(() => (window as unknown as { saves: unknown[] }).saves.length === 1)
    const saves = await page.evaluate(() => (window as unknown as { saves: Array<{ content: string }> }).saves)
    assert.ok(saves[0]!.content.includes('serverName: fixture-mcp'))

    await page.goto(`${baseUrl}/?unverified`)
    const unverifiedOverview = await page.evaluate(() => (window as unknown as { overview: AgentCategorySummary[] }).overview)
    assert.equal(unverifiedOverview.find(c => c.category === 'mcp')?.readOnlyReason, '版本未验证')
    assert.equal(unverifiedOverview.find(c => c.category === 'model')?.readOnlyReason, '版本未验证')
    await tab('MCP').click()
    assert.equal(await page.locator('[data-add]').isVisible(), false)
  } finally {
    await browser?.close()
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
