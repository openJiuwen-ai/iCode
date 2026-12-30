// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { once } from 'node:events'
import { createServer } from 'node:http'
import { build } from 'esbuild'
import { launchTestBrowser, openAntdSelectDropdown } from '../../../../engineering/testing/browser.js'
import { caseTest, checkpoint } from '../../../../engineering/testing/flow-test.js'
import { enterpriseFixtureIdentity } from './enterprise-ui.fixture.js'
import { type EnterpriseConnection } from '@icode-teams/plugin-sdk/foundation/connection-vault'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packEnterpriseConnections } from '../../../domain/enterprise-connections/pack.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { checkedEnterpriseIdentity, type EnterpriseIdentityState } from '../../../foundation/account-access/src/contract.js'
import { registeredPages, resolveComposition } from '../../../../framework/client/ui/src/page-registry.js'

caseTest('enterprise page provides the builtin connections route once and preserves source picker regions', { category:'unit', reason:'Checks the real packed manifest and UI declarations against the production page registry and composition; a duplicate standalone page or an empty builtin route must fail.' },async()=>{
  const directory=await mkdtemp(join(tmpdir(),'enterprise-route-'))
  try {
    const artifact=await packEnterpriseConnections('1.0.0',join(directory,'client.json'))
    const ui=await importFixtureModule(`data:text/javascript;base64,${Buffer.from(artifact.files['ui.js']).toString('base64')}`)
    checkpoint.deepEqual(artifact.manifest.contributions,ui.contributions)
    checkpoint.deepEqual(artifact.manifest.uiExtensions,ui.uiExtensions)
    checkpoint.deepEqual(ui.contributions.filter((item:{slot:string})=>item.slot==='page'),[{id:'enterprise-connections-page',slot:'page',title:'企业连接',icon:'integrations',hostPage:'connections',region:'main'}])
    checkpoint.deepEqual(ui.contributions.filter((item:{slot:string})=>item.slot==='region').map((item:{target:string})=>item.target),['assistant.connections','project.source-picker','project.repository-picker','task.external-records'])
    const slots=ui.contributions.map((item:object)=>({...item,bundleId:'enterprise-connections'})),context={device:'local' as const,preview:false},pages=registeredPages(slots,context)
    const entries=pages.filter(page=>page.title==='企业连接');checkpoint.equal(entries.length,1);checkpoint.equal(entries[0].route,'connections');checkpoint.equal(entries[0].groupId,'team')
    checkpoint.equal(pages.some(page=>page.route.startsWith('extension/enterprise-connections/')),false)
    const composition=resolveComposition(entries[0],{path:'connections'},slots,context)
    checkpoint.equal(composition.issue,undefined);checkpoint.equal(composition.entries.length,1);checkpoint.equal(composition.entries[0].item.bundleId,'enterprise-connections');checkpoint.equal(composition.entries[0].item.id,'enterprise-connections-page')
  }finally{await rm(directory,{recursive:true,force:true})}
})
let cachedEnterpriseBundle: Promise<{ outputFiles: [{ text: string }] }> | undefined
async function fixture(publicView = false, options: { connected?: boolean; repositoryDenied?: boolean; multiple?: boolean; checkDenied?: boolean; loseWriteReply?: boolean; hideReceipts?: boolean; enabled?: boolean; canManage?: boolean; changeAfterCheck?: boolean; enterpriseManager?: boolean; codehub?: boolean; staleCodehubInstance?: boolean; codehubReject?: string; narrowCodehubHost?: boolean; ownerRequiredTest?: boolean } = {}) {
  cachedEnterpriseBundle ??= build({ stdin: { contents: 'import { mountEnterpriseFixture } from "./business/tests/integration/enterprise-connections/enterprise-ui.fixture.ts"; mountEnterpriseFixture();', resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, platform: 'browser', format: 'esm', define: { 'process.env.NODE_ENV': '"production"', BUNDLE_VERSION:'"1.0.0-test"' } }).then(res => ({ outputFiles: [{ text: res.outputFiles[0].text }] }))
  const bundle = await cachedEnterpriseBundle
  const calls: Array<Record<string, unknown>> = [], errors: string[] = [], receipts = new Map<string, unknown>(); let hideReceipts = options.hideReceipts ?? false
  const configuration = { teamId: 'team-a', name: '研发主账号', projectIds: ['project-a'], maintainedBy: 'author', updatedAt: '2026-11-09T10:00:00Z', canManage: options.canManage !== false }
  let connections: EnterpriseConnection[] = options.connected === false ? [] : [{ ...configuration, connectionId: 'connection-a', provider: 'github', instance: 'https://api.github.com', accountId: '44', login: 'remote-user', revision: 1, lastCheck: undefined }]
  if (options.codehub && options.connected !== false) connections.push(
    { ...configuration, connectionId: 'codehub-dev', name: '示例代码库', provider: 'codehub', instance: options.staleCodehubInstance ? 'https://legacy.example.com/api/v4' : 'https://g.codehub.example.com/api/v4', accountId: '7788', login: 'codehub-user', revision: 1, lastCheck: undefined },
    { ...configuration, connectionId: 'codehub-open', name: '开放代码库', provider: 'codehub', instance: 'https://open.codehub.example.com/api/v4', accountId: '9900', login: 'open-codehub-user', revision: 1, lastCheck: undefined },
    ...(options.narrowCodehubHost ? [{ ...configuration, connectionId: 'codehub-narrow', name: '窄名代码库', provider: 'codehub' as const, instance: 'https://a.codehub.example.com/api/v4', accountId: '1010', login: 'narrow-codehub-user', revision: 1, lastCheck: undefined }] : []),
  )
  if (options.multiple) connections.push({ ...connections[0], connectionId: 'connection-b', name: '发布机器人', accountId: '55', login: 'another-user', lastCheck: { checkedAt: '2026-11-04T01:01:00Z', outcome: 'failed', code: 'github-access-denied' } })
  const sourceRef = { provider: 'github', instance: 'https://api.github.com', repositoryId: '123', kind: 'issue', number: 7 }
  const systems = options.enabled === false ? [] : [{ provider: 'github', componentId: 'enterprise-connections-server', name: 'GitHub', instance: 'https://api.github.com' },
    ...(options.codehub ? [{ provider: 'codehub', componentId: 'enterprise-connections-server', name: 'CodeHub', instance: 'https://codehub.example.com', userConfigurableInstance: true, allowedHosts: ['*.codehub.example.com'] }] : [])]
  const enterprise: EnterpriseIdentityState = { revision: 0, config: null, canManage: options.enterpriseManager ?? false, credentials: { login: true, directory: true } }
  const evidence = { title: '来自 GitHub 的事项', state: 'open', url: 'https://github.com/org/repo/issues/7', capture: 'issue-body' }
  const reply = (command: Record<string, unknown>) => {
    switch (command.action) {
      case 'enterprise': {
        const input = command.input as Record<string, unknown>
        if (input.action === 'get') return enterprise
        if (!enterprise.canManage) throw Object.assign(new Error('需要企业接入管理权限'), { status: 403, expected: true })
        if (input.action === 'save') {
          if (input.expectedRevision !== enterprise.revision) throw Object.assign(new Error('企业配置已变化'), { status: 409, expected: true })
          enterprise.config = checkedEnterpriseIdentity(input.config); enterprise.revision++
          return { revision: enterprise.revision, state: 'applied' }
        }
        if (input.action === 'check') return input.kind === 'login' ? { outcome: 'configuration-ready' } : { outcome: 'passed', employee: { username: 'x30010001', enterpriseSubject: 'x30010001', employeeNumber: '30010001', displayName: '张三', department: '平台研发部', directoryRevision: enterprise.revision } }
        throw new Error('Unexpected enterprise identity command')
      }
      case 'task.sync.latest': return { jobId: null }
      case 'task.list': return { contractVersion: 1, tasks: [], hasMore: false }
      case 'task.configuration.effective': return { contractVersion: 1, projectId: 'project-a', model:'project-templates', defaultTemplateId:'default', source: 'project-template', teamRevision: 1, projectRevision: 0, entries: [{ typeId: 'default', name: '普通任务', typeRevision: 1, template: { id: 'builtin.task.default', version: '1.0.0', manifestSha256: 'a'.repeat(64) }, templateTitle: '直接处理' }] }
      case 'request-identity': return enterpriseFixtureIdentity
      case 'connection.disconnect-once': {
        const prior = receipts.get(String(command.operationId)); if (prior) return prior
        connections = connections.filter(item => item.connectionId !== command.connectionId)
        const receipt = { contractVersion: 2, teamId: 'team-a', operationId: command.operationId, state: 'committed', connectionId: command.connectionId, disconnected: true }; receipts.set(String(command.operationId), receipt); return receipt
      }
      case 'connection.connect-once': {
        const prior = receipts.get(String(command.operationId)); if (prior) return prior
        const codehub = command.provider === 'codehub'
        if (options.codehubReject && codehub) {
          receipts.set(String(command.operationId), { contractVersion: 2, teamId: 'team-a', operationId: command.operationId, state: 'rejected', code: options.codehubReject })
          throw Object.assign(new Error(String(options.codehubReject)), { status: options.codehubReject === 'connection-instance-invalid' ? 400 : 403, expected: true })
        }
        if (command.token === 'invalid-test-token') { receipts.set(String(command.operationId), { contractVersion: 2, teamId: 'team-a', operationId: command.operationId, state: 'rejected', code: 'github-access-denied' }); throw Object.assign(new Error(`invalid credential ${String(command.token)}`), { status: 403, expected: true }) }
        const connection: EnterpriseConnection = { ...configuration, name: String(command.name), projectIds: command.projectIds as string[], connectionId: String(command.connectionId ?? (codehub ? 'codehub-new' : 'connection-a')), provider: codehub ? 'codehub' : 'github', instance: String(command.expectedInstance), accountId: codehub ? '7788' : '44', login: codehub ? 'codehub-user' : 'remote-user', revision: Number(command.expectedRevision) + 1, lastCheck: { checkedAt: new Date().toISOString(), outcome: 'passed' } }
        connections = [...connections.filter(item => item.connectionId !== connection.connectionId), connection]
        const receipt = { contractVersion: 2, teamId: 'team-a', operationId: command.operationId, state: 'committed', connection }; receipts.set(String(command.operationId), receipt); return receipt
      }
      case 'connection.test': {
        if (command.token === 'system-unavailable-test-token') throw Object.assign(new Error('connection-system-unavailable'), { status: 503, expected: true })
        if (command.token === 'rate-limited-test-token') throw Object.assign(new Error('codehub-rate-limited'), { status: 503, expected: true })
        if (command.token === 'service-down-test-token') throw Object.assign(new Error('codehub-credential-corrupt'), { status: 503, expected: true })
        if (command.provider === 'codehub') {
          if (options.ownerRequiredTest) throw Object.assign(new Error('connection-project-owner-required'), { status: 403, expected: true })
          let url: URL
          try { url = new URL(String(command.instance)) } catch { throw Object.assign(new Error('connection-instance-invalid'), { status: 400, expected: true }) }
          if (url.protocol !== 'https:' || !['', '/', '/api/v4', '/api/v4/'].includes(url.pathname)) throw Object.assign(new Error('connection-instance-invalid'), { status: 400, expected: true })
          const host = url.hostname.toLowerCase()
          if (!host.endsWith('.codehub.example.com') || host.length <= '.codehub.example.com'.length) throw Object.assign(new Error('connection-instance-not-allowed'), { status: 403, expected: true })
          if (command.token === 'invalid-test-token') throw Object.assign(new Error('codehub-access-denied: bad private token'), { status: 403, expected: true })
          return { contractVersion: 2, provider: 'codehub', instance: `${url.origin}/api/v4`, accountId: '7788', login: 'codehub-user', checkedAt: new Date().toISOString() }
        }
        if (command.token === 'invalid-test-token') throw Object.assign(new Error('github-access-denied'), { status: 403, expected: true })
        return { contractVersion: 2, provider: 'github', instance: 'https://api.github.com', accountId: '44', login: 'remote-user', checkedAt: new Date().toISOString() }
      }
      case 'connection.operation.get': if (hideReceipts || !receipts.has(String(command.operationId))) throw Object.assign(new Error('connection-operation-not-found'), { status: 404 }); return receipts.get(String(command.operationId))
      case 'connection.check': {
        const index = connections.findIndex(item => item.connectionId === command.connectionId)
        const checked: EnterpriseConnection = { ...connections[index], lastCheck: { checkedAt: new Date().toISOString(), outcome: options.checkDenied ? 'failed' : 'passed', ...(options.checkDenied ? { code: 'github-access-denied' } : {}) } }
        connections[index] = options.changeAfterCheck ? { ...checked, revision: checked.revision + 1, name: '其他维护人已更新' } : checked
        return checked
      }
      case 'project.access.resolve': return { contractVersion: 1, subject: 'author', projectId: 'project-a', teamId: 'team-a', access: publicView ? 'public' : 'member', permissions: { read: true, contribute: !publicView } }
      case 'project.blueprint.get': return { contractVersion: 1, subject: 'author', projectId: 'project-a', blueprint: null, permissions: { read: true, publish: !publicView } }
      case 'connection.list': return { contractVersion: 2, teamId: 'team-a', systems, projects: [{ projectId: 'project-a', name: 'iCode Teams', canManage: options.canManage !== false }], canManage: options.canManage !== false, connections: options.enabled === false ? [] : connections }
      case 'repository.resolve': return { repositoryId: '123', instance: 'https://api.github.com', fullName: 'org/repo', url: 'https://github.com/org/repo', private: true }
      case 'repository.list': return { items: [{ repositoryId: '123', instance: 'https://api.github.com', fullName: 'org/repo', url: 'https://github.com/org/repo', private: true }] }
      case 'source.list': return { items: [{ sourceRef, externalVersion: '2026-11-04T01:00:00Z', checkedAt: '2026-11-04T01:01:00Z', evidence }] }
      case 'datasource.providers': return { providers: [] }
      case 'source.current': return { sourceRef, externalVersion: '2026-11-04T01:00:00Z', checkedAt: '2026-11-04T01:01:00Z', evidence: { ...evidence, text: '仅详情请求读取的当前正文' } }
      default: throw new Error(`Unexpected UI action ${String(command.action)}`)
    }
  }
  const server = createServer((request, response) => {
    if (request.url === '/fixture.js') { response.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle.outputFiles[0].text); return }
    if (request.url?.startsWith('/api/otlp/')) { response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return }
    if (request.url?.startsWith('/api/bundles/')) { let body = ''; request.on('data', chunk => { body += chunk }); request.on('end', () => { try {
      const command = JSON.parse(body); calls.push(command)
      if (/^(connection|repository|source)\./.test(String(command.action)) && (command.contractVersion !== 2 || command.teamId !== 'team-a')) throw new Error('team scope missing')
      if (command.action === 'repository.resolve' && options.repositoryDenied) { response.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'github-access-denied: reconnect with access to this repository' })); return }
      if (command.action !== 'request-identity' && JSON.stringify(JSON.parse(String(request.headers['x-icode-expected-identity']))) !== JSON.stringify(enterpriseFixtureIdentity)) throw new Error('identity guard missing')
      const result = reply(command)
      if (options.loseWriteReply && ['connection.connect-once', 'connection.disconnect-once'].includes(command.action)) { response.writeHead(502, { 'content-type': 'application/json' }).end('{"error":"simulated response loss"}'); return }
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ result }))
    } catch (error) {
      const status = (error as { status?: number }).status ?? 400
      if (status !== 404 && !(error as { expected?: boolean }).expected) errors.push(String(error))
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
    } }); return }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><html><meta charset="utf-8"><script type="module" src="/fixture.js"></script></html>')
  }).listen(0, '127.0.0.1'); await once(server, 'listening')
  const browser = await launchTestBrowser(), page = await browser.newPage(); page.setDefaultTimeout(6000); page.on('pageerror', error => errors.push(error.message))
  return { page, calls, errors, allowReceipts() { hideReceipts = false }, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, async close() { await browser.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) } }
}
async function fillConfiguration(page: import('playwright').Page) {
  const dialog = page.getByRole('dialog')
  if (!(await dialog.getByLabel('配置名称', { exact: true }).inputValue())) await dialog.getByLabel('配置名称', { exact: true }).fill('研发主账号')
  const projectDropdown = await openAntdSelectDropdown(page, dialog.getByLabel('适用项目', { exact: true }))
  await projectDropdown.getByText('iCode Teams', { exact: true }).click()
}
caseTest('enabled enterprise systems remain visible without team authorization and disabled systems are absent', { category: 'unit', reason: 'Exercises the actual overview against capability responses independently of configuration rows; no provider is invented by the UI.' }, async t => {
  const enabled = await fixture(false, { connected: false }); t.after(() => enabled.close())
  await enabled.page.goto(`${enabled.url}/?connections=1`)
  await enabled.page.getByRole('button', { name: '配置', exact: true }).waitFor()
  checkpoint.equal(await enabled.page.getByText('GitHub', { exact: true }).count(), 1)
  checkpoint.equal(await enabled.page.getByText('未配置', { exact: true }).count(), 1)
  checkpoint.equal(await enabled.page.getByRole('button', { name: '添加连接', exact: true }).count(), 0)
  const disabled = await fixture(false, { connected: false, enabled: false }); t.after(() => disabled.close())
  await disabled.page.goto(`${disabled.url}/?connections=1`)
  await disabled.page.getByText('企业尚未开启连接能力', { exact: true }).waitFor()
  checkpoint.equal(await disabled.page.getByText('GitHub', { exact: true }).count(), 0)
  checkpoint.equal(await disabled.page.getByRole('button', { name: '配置', exact: true }).count(), 0)
  checkpoint.deepEqual([...enabled.errors, ...disabled.errors], [])
})
caseTest('members see team authorizations without management controls and another team journal cannot block this team', { category: 'unit', reason: 'Checks read-only presentation and the team partition of the real recovery journal without claiming service-side authority from hidden buttons.' }, async t => {
  const host = await fixture(false, { canManage: false }); t.after(() => host.close())
  const key = `icode.enterprise-connection.operation.v2:${encodeURIComponent(JSON.stringify([enterpriseFixtureIdentity, 'team-b']))}`
  await host.page.addInitScript(({key}) => localStorage.setItem(key, JSON.stringify({version:2,operationId:'another-team-operation',kind:'disconnect',connectionId:'another-team-configuration',expectedRevision:1})), {key})
  await host.page.goto(`${host.url}/?connections=1`)
  await host.page.getByRole('button', { name: '管理配置', exact: true }).click()
  checkpoint.equal(await host.page.getByRole('button', { name: '添加团队配置', exact: true }).isDisabled(), true)
  await host.page.getByRole('button', { name: '查看', exact: true }).click()
  checkpoint.equal(await host.page.getByLabel('GitHub 访问令牌', { exact: true }).count(), 0)
  checkpoint.equal(await host.page.getByRole('button', { name: '验证并保存', exact: true }).count(), 0)
  checkpoint.equal(await host.page.getByRole('button', { name: '检查授权', exact: true }).count(), 0)
  checkpoint.equal(await host.page.getByRole('button', { name: '核对原操作', exact: true }).count(), 0)
  checkpoint.deepEqual(host.errors, [])
})
caseTest('enterprise source region emits stable source identity and clears private content on account rotation', { category: 'unit', reason: 'Exercises the production UI transport and emitted DTO in Chromium; authority and persistence are separately covered by the real PG business flow.' }, async t => {
  const host = await fixture(); t.after(() => host.close()); const { page } = host
  await page.goto(host.url); await page.getByRole('heading', { name: 'org/repo', exact: true }).waitFor()
  await page.getByRole('button', { name: '#7 来自 GitHub 的事项', exact: true }).click(); await page.getByText('仅详情请求读取的当前正文', { exact: true }).waitFor()
  await page.getByRole('button', { name: '返回来源列表', exact: true }).click(); await page.getByRole('row', { name: /#7 来自 GitHub 的事项/ }).getByRole('checkbox').check()
  await page.getByRole('button', { name: '选择 1 个来源', exact: true }).click(); await page.waitForFunction('document.getElementById("intent").textContent.length > 0')
  const intent = JSON.parse(await page.locator('#intent').innerText()); checkpoint.equal(intent.type, 'source.selected'); checkpoint.equal(intent.sources[0].enterprise.sourceRef.repositoryId, '123'); checkpoint.equal(intent.sources[0].enterprise.connectionId, 'connection-a'); checkpoint.equal(intent.sources[0].body, ''); checkpoint.equal(host.calls.some(call => call.action === 'source.observe'), false)
  await page.evaluate('window.dispatchEvent(new Event("teams-account-state-changed"))'); await page.getByRole('alert').filter({ hasText: '账号或团队已变化' }).waitFor(); checkpoint.equal(await page.getByRole('button', { name: '#7 来自 GitHub 的事项', exact: true }).count(), 0); checkpoint.deepEqual(host.errors, [])
})

caseTest('task list polling preserves the selected repository and source without repeating GitHub reads', { category: 'unit', reason: 'Mounts the real task page, region composition and enterprise picker together; actual background task polling must not reset the open picker.', timeout: 30000 }, async t => {
  const host = await fixture(); t.after(() => host.close()); const { page } = host
  await page.clock.install()
  await page.goto(`${host.url}/?workspace=1`)
  await page.getByRole('cell', { name: /还没有项目任务/ }).getByRole('button', { name: '创建任务' }).click()
  await page.getByRole('button', { name: '从来源添加', exact: true }).click()
  await page.getByRole('heading', { name: 'org/repo', exact: true }).waitFor()
  await page.getByRole('row', { name: /#7 来自 GitHub 的事项/ }).getByRole('checkbox').check()
  await page.getByRole('button', { name: '选择 1 个来源', exact: true }).waitFor()
  const reads = () => host.calls.filter(call => ['project.access.resolve', 'connection.list', 'repository.resolve', 'repository.list', 'source.list'].includes(String(call.action))).map(call => call.action)
  const initialReads = reads()
  for (let i = 0; i < 2; i++) {
    const next = page.waitForResponse(response => response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'task.list')
    await page.clock.fastForward(30000); await next
  }
  checkpoint.equal(await page.getByRole('button', { name: '选择 1 个来源', exact: true }).count(), 1)
  checkpoint.deepEqual(reads(), initialReads)
  checkpoint.equal(host.calls.some(call => call.action === 'repository.list'), false)
  await page.getByRole('button', { name: '选择 1 个来源', exact: true }).click()
  await page.getByLabel('标题', { exact: true }).waitFor()
  checkpoint.deepEqual(host.errors, [])
})
caseTest('public project cannot cause enterprise connection or source reads', { category: 'unit', reason: 'Verifies the actual region checks the authoritative project Owner response before loading private remote connections.' }, async t => {
  const host = await fixture(true); t.after(() => host.close()); await host.page.goto(host.url); await host.page.getByRole('alert').filter({ hasText: '仅项目成员' }).waitFor(); checkpoint.deepEqual(host.calls.map(call => call.action), ['project.access.resolve']); checkpoint.deepEqual(host.errors, [])
})

caseTest('enterprise navigation page opens connection management and performs explicit credential connect and disconnect', { category: 'unit', reason: 'Loads the real page contribution and its credential actions through identity-bound HTTP, without preview or stored browser credentials.' }, async t => {
  const host = await fixture(); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`); await page.getByRole('heading', { name: '企业连接', exact: true }).waitFor()
  checkpoint.deepEqual(host.calls.map(call => call.action), ['request-identity', 'connection.list'])
  if (process.env.ICODE_ENTERPRISE_UI_ARTIFACTS) { await mkdir(process.env.ICODE_ENTERPRISE_UI_ARTIFACTS,{recursive:true}); await page.locator('#root').screenshot({path:join(process.env.ICODE_ENTERPRISE_UI_ARTIFACTS,'overview.png'),animations:'disabled'}) }
  await page.getByRole('button', { name: '管理配置', exact: true }).click(); await page.getByRole('button', { name: '管理', exact: true }).click(); await page.getByRole('dialog').waitFor()
  checkpoint.deepEqual(host.calls.map(call => call.action), ['request-identity', 'connection.list'])
  checkpoint.equal(await page.getByLabel('GitHub 访问令牌', { exact: true }).inputValue(), '')
  await page.getByRole('button', { name: '移除配置', exact: true }).click(); await page.getByRole('button', { name: /^移\s*除$/ }).click()
  await page.getByText('此团队尚未配置授权', { exact: true }).waitFor()
  const entry=page.getByRole('navigation',{name:'应用导航'}).getByRole('link',{name:'企业连接',exact:true});checkpoint.equal(await entry.count(),1);checkpoint.equal(await entry.getAttribute('href'),'#connections');checkpoint.equal(await entry.getAttribute('data-group'),'team')
  await page.getByRole('button', { name: '添加团队配置', exact: true }).click()
  await page.getByLabel('GitHub 访问令牌', { exact: true }).fill('test-personal-token')
  await fillConfiguration(page)
  await page.getByRole('button', { name: '验证并保存', exact: true }).click()
  await page.getByRole('button', { name: '管理', exact: true }).waitFor()
  checkpoint.equal(host.calls.some(call => call.action === 'connection.connect-once' && call.expectedRevision === 0), true); checkpoint.equal(host.calls.some(call => call.action === 'connection.disconnect-once' && call.expectedRevision === 1), true)
  checkpoint.equal(host.calls.find(call => call.action === 'connection.connect-once')?.expectedInstance, 'https://api.github.com')
  checkpoint.equal(host.calls.some(call => ['connection.connect', 'connection.disconnect', 'repository.list', 'source.list'].includes(String(call.action))), false)
  checkpoint.equal(await page.evaluate('Object.values(localStorage).some(value => value.includes("test-personal-token"))'), false); checkpoint.deepEqual(host.errors, [])
})

caseTest('project source picker connects once and loads only the configured repository', { category: 'unit', reason: 'A missing credential must return to the project source list directly without enumerating unrelated repositories.' }, async t => {
  const host = await fixture(false, { connected: false }); t.after(() => host.close()); const { page } = host
  await page.goto(host.url); await page.getByRole('button', { name: '添加 GitHub 团队配置', exact: true }).click(); await page.getByLabel('GitHub 访问令牌', { exact: true }).fill('test-personal-token')
  await fillConfiguration(page); await page.getByRole('button', { name: '验证并保存', exact: true }).click()
  await page.getByRole('button', { name: '#7 来自 GitHub 的事项', exact: true }).waitFor()
  checkpoint.equal(host.calls.some(call => call.action === 'repository.resolve' && call.projectId === 'project-a'), true)
  checkpoint.equal(host.calls.some(call => call.action === 'repository.list'), false)
  checkpoint.equal(await page.getByRole('button', { name: '选择仓库', exact: true }).count(), 0)
  checkpoint.deepEqual(host.errors, [])
})
caseTest('project repository denial stays explicit without loading other repositories or retrying automatically', { category: 'unit', reason: 'A repository-specific authorization failure must remain visible and must not change the requested source scope.' }, async t => {
  const host = await fixture(false, { repositoryDenied: true }); t.after(() => host.close()); const { page } = host
  await page.goto(host.url); await page.getByRole('alert').filter({ hasText: '无法访问项目仓库' }).waitFor()
  checkpoint.equal(host.calls.some(call => ['repository.list', 'source.list'].includes(String(call.action))), false)
  checkpoint.equal(host.calls.filter(call => call.action === 'repository.resolve').length, 1)
  await page.getByRole('button', { name: '重新读取', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: '无法访问项目仓库' }).waitFor()
  checkpoint.equal(host.calls.filter(call => call.action === 'repository.resolve').length, 2)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('connection inventory manages multiple team authorizations with explicit identity checks and bound credential updates', { category: 'unit', reason: 'Drives the production page and management modal through the identity guard; neither opening details nor checking an account may enumerate repositories.' }, async t => {
  const host = await fixture(false, { multiple: true, checkDenied: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('button', { name: '管理配置', exact: true }).click()
  await page.getByRole('button', { name: '管理', exact: true }).first().waitFor()
  checkpoint.equal(await page.getByRole('button', { name: '管理', exact: true }).count(), 2)
  checkpoint.equal(await page.getByText('未检查', { exact: true }).count(), 1)
  checkpoint.equal(await page.getByText('授权失效', { exact: true }).count(), 1)
  await page.getByRole('button', { name: '管理', exact: true }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText('维护人', { exact: true }).waitFor()
  checkpoint.equal(await dialog.getByText('个人', { exact: true }).count(), 0)
  checkpoint.equal(host.calls.some(call => call.action === 'connection.check'), false)
  await dialog.getByRole('button', { name: '检查授权', exact: true }).click()
  await dialog.getByRole('alert').filter({ hasText: '授权已失效' }).waitFor()
  checkpoint.equal(host.calls.filter(call => call.action === 'connection.check').length, 1)
  await dialog.getByLabel('GitHub 访问令牌', { exact: true }).fill('replacement-token')
  await dialog.getByRole('button', { name: '验证并保存', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  const update = host.calls.find(call => call.action === 'connection.connect-once')
  checkpoint.equal(update?.connectionId, 'connection-a'); checkpoint.equal(update?.expectedRevision, 1); checkpoint.equal(update?.expectedInstance, 'https://api.github.com')
  checkpoint.equal(host.calls.some(call => ['repository.list', 'repository.resolve', 'source.list'].includes(String(call.action))), false)
  await page.getByRole('button', { name: '管理', exact: true }).first().click()
  checkpoint.equal(await page.getByLabel('GitHub 访问令牌', { exact: true }).inputValue(), '')
  checkpoint.equal(await page.evaluate('Object.values(localStorage).some(value => value.includes("replacement-token"))'), false)
  await page.evaluate('window.dispatchEvent(new Event("teams-account-state-changed"))')
  await page.getByRole('alert').filter({ hasText: '账号或团队已变化' }).waitFor()
  checkpoint.equal(await page.getByRole('dialog').count(), 0); checkpoint.equal(await page.getByText('remote-user', { exact: true }).count(), 0)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('a removed selected authorization is never silently replaced by another team credential', { category: 'unit', reason: 'Exercises the real source picker after deletion while another valid configuration remains; only explicit selection may cause another credential to be used.' }, async t => {
  const host = await fixture(false, { multiple: true }); t.after(() => host.close())
  const {page} = host
  await page.goto(host.url)
  await page.getByRole('heading', {name:'org/repo',exact:true}).waitFor()
  await page.getByRole('button', {name:'管理配置',exact:true}).click()
  await page.getByRole('button', {name:'移除配置',exact:true}).click()
  await page.getByRole('button', {name:/^移\s*除$/}).click()
  await page.getByText('所选团队配置已不可用，请重新选择',{exact:true}).waitFor()
  checkpoint.equal(host.calls.some(call=>call.action==='repository.resolve' && call.connectionId==='connection-b'),false)
  await page.getByLabel('团队授权配置',{exact:true}).click()
  await page.getByText('发布机器人 · another-user',{exact:true}).last().click()
  await page.getByRole('heading', {name:'org/repo',exact:true}).waitFor()
  checkpoint.equal(host.calls.some(call=>call.action==='repository.resolve' && call.connectionId==='connection-b'),true)
  checkpoint.deepEqual(host.errors,[])
})
caseTest('an open authorization draft keeps its original revision when another maintainer changes the configuration', { category:'unit', reason:'Simulates a concurrent committed update between check and list refresh; the production form must keep its original intent and block overwriting the newer revision.' }, async t=>{
  const host=await fixture(false,{changeAfterCheck:true});t.after(()=>host.close());const {page}=host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('button',{name:'管理配置',exact:true}).click()
  await page.getByRole('button',{name:'管理',exact:true}).click()
  await page.getByLabel('GitHub 访问令牌',{exact:true}).fill('unsaved-token')
  await page.getByRole('button',{name:'检查授权',exact:true}).click()
  await page.getByRole('alert').filter({hasText:'配置已变化'}).waitFor()
  checkpoint.equal(await page.getByLabel('配置名称',{exact:true}).inputValue(),'研发主账号')
  checkpoint.equal(await page.getByRole('button',{name:'验证并保存',exact:true}).isDisabled(),true)
  checkpoint.equal(host.calls.some(call=>call.action==='connection.connect-once'),false)
  checkpoint.deepEqual(host.errors,[])
})
caseTest('lost credential write reply survives reload as secret-free metadata and reconciles the original operation without replay', { category: 'unit', reason: 'Verifies the real UI journal, once command and operation.get protocol after an uncertain HTTP result, including recovery after reload.' }, async t => {
  const host = await fixture(false, { connected: false, loseWriteReply: true, hideReceipts: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('button', { name: '配置', exact: true }).click()
  await page.getByLabel('GitHub 访问令牌', { exact: true }).fill('lost-secret-token')
  await fillConfiguration(page); await page.getByRole('button', { name: '验证并保存', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: '操作结果尚未确认' }).waitFor()
  checkpoint.equal(await page.getByLabel('GitHub 访问令牌', { exact: true }).inputValue(), '')
  const original = host.calls.find(call => call.action === 'connection.connect-once')!
  const stored = String(await page.evaluate('JSON.stringify(Object.values(localStorage))'))
  checkpoint.equal(stored.includes('lost-secret-token'), false); checkpoint.equal(stored.includes(String(original.operationId)), true)
  await page.reload()
  await page.getByRole('button', { name: '核对原操作', exact: true }).waitFor()
  checkpoint.equal(await page.getByRole('button', { name: '管理配置', exact: true }).isDisabled(), true)
  host.allowReceipts()
  await page.getByRole('button', { name: '核对原操作', exact: true }).click()
  await page.getByRole('button', { name: '核对原操作', exact: true }).waitFor({ state: 'hidden' })
  checkpoint.equal(host.calls.filter(call => call.action === 'connection.connect-once').length, 1)
  checkpoint.equal(host.calls.filter(call => call.action === 'connection.operation.get').every(call => call.operationId === original.operationId), true)
  checkpoint.deepEqual(await page.evaluate('Object.entries(localStorage).filter(([key]) => key.startsWith("icode.enterprise-connection.operation.v2:"))'), [])
  checkpoint.equal(host.calls.some(call => call.action === 'repository.list'), false)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('rejected credentials resolve their terminal receipt without echoing errors or blocking a corrected new intent', { category: 'unit', reason: 'The server deliberately reflects a fake credential in its HTTP error; production UI must display only a controlled rejection and clear only the settled operation metadata.' }, async t => {
  const host = await fixture(false, { connected: false }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('button', { name: '配置', exact: true }).click()
  await page.getByLabel('GitHub 访问令牌', { exact: true }).fill('invalid-test-token')
  await fillConfiguration(page); await page.getByRole('button', { name: '验证并保存', exact: true }).click()
  await page.getByRole('alert').filter({ hasText: '授权未通过' }).waitFor()
  checkpoint.equal(await page.getByRole('tab', { name: '企业身份', exact: true }).isDisabled(), true)
  checkpoint.equal(await page.getByLabel('GitHub 访问令牌', { exact: true }).inputValue(), '')
  checkpoint.equal((await page.locator('body').innerText()).includes('invalid-test-token'), false)
  checkpoint.equal(await page.getByRole('button', { name: '核对原操作', exact: true }).count(), 0)
  checkpoint.equal(host.calls.filter(call => call.action === 'connection.connect-once').length, 1)
  await page.getByLabel('GitHub 访问令牌', { exact: true }).fill('corrected-test-token')
  checkpoint.equal(await page.getByLabel('配置名称', {exact:true}).inputValue(), '研发主账号')
  await page.getByRole('dialog').getByRole('button', { name: '验证并保存', exact: true }).click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  const writes = host.calls.filter(call => call.action === 'connection.connect-once')
  checkpoint.equal(writes.length, 2); checkpoint.notEqual(writes[0].operationId, writes[1].operationId)
  checkpoint.equal(await page.evaluate('Object.values(localStorage).some(value => value.includes("test-token"))'), false)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('uncertain disconnect recovers its original revision after reload without another write', { category: 'unit', reason: 'Covers disconnect uncertainty independently from credential creation; recovery may read only the identity-bound original operation receipt.' }, async t => {
  const host = await fixture(false, { loseWriteReply: true, hideReceipts: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('button', { name: '管理配置', exact: true }).click()
  await page.getByRole('button', { name: '管理', exact: true }).click()
  await page.getByRole('button', { name: '移除配置', exact: true }).click()
  await page.getByRole('button', { name: /^移\s*除$/ }).click()
  await page.getByRole('alert').filter({ hasText: '操作结果尚未确认' }).waitFor()
  const original = host.calls.find(call => call.action === 'connection.disconnect-once')!
  checkpoint.equal(original.connectionId, 'connection-a'); checkpoint.equal(original.expectedRevision, 1)
  await page.reload(); await page.getByRole('button', { name: '核对原操作', exact: true }).waitFor()
  host.allowReceipts(); await page.getByRole('button', { name: '核对原操作', exact: true }).click()
  await page.getByRole('button', { name: '核对原操作', exact: true }).waitFor({ state: 'hidden' })
  await page.getByText('未配置', { exact: true }).waitFor()
  checkpoint.equal(host.calls.filter(call => call.action === 'connection.disconnect-once').length, 1)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('codehub systems expose per-connection instance hosts while editing keeps the address read-only', { category: 'unit', reason: 'Multiple CodeHub instances under one team must stay distinguishable by instance host, and existing configurations must never allow cross-instance edits.' }, async t => {
  const host = await fixture(false, { codehub: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('row', { name: /CodeHub/ }).getByLabel('管理配置', { exact: true }).click()
  await page.getByRole('heading', { name: 'CodeHub', exact: true }).waitFor()
  checkpoint.equal(await page.getByText('GitHub', { exact: true }).count(), 0)
  checkpoint.equal(await page.getByRole('columnheader', { name: '实例地址', exact: true }).count(), 1)
  checkpoint.equal(await page.getByText('g.codehub.example.com', { exact: true }).count(), 1)
  checkpoint.equal(await page.getByText('open.codehub.example.com', { exact: true }).count(), 1)
  await page.getByRole('cell', { name: 'g.codehub.example.com' }).hover()
  await page.getByText('https://g.codehub.example.com/api/v4', { exact: true }).waitFor()
  await page.getByRole('button', { name: '管理', exact: true }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).waitFor()
  checkpoint.equal(await dialog.getByLabel('系统 API 地址', { exact: true }).isDisabled(), true)
  checkpoint.equal(await dialog.getByLabel('系统 API 地址', { exact: true }).inputValue(), 'https://g.codehub.example.com/api/v4')
  checkpoint.equal(await dialog.getByLabel('API 地址', { exact: true }).count(), 0)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('a new codehub configuration accepts the instance URL, tests it read-only, and submits the normalized expectedInstance', { category: 'unit', reason: 'User-configurable CodeHub systems require the typed address to flow through connection.test and connect-once as expectedInstance without touching the pending journal.' }, async t => {
  const host = await fixture(false, { connected: false, codehub: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('row', { name: /CodeHub/ }).getByLabel('配置', { exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('API 地址', { exact: true }).fill('https://g.codehub.example.com')
  await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).fill('codehub-token')
  await fillConfiguration(page)
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await dialog.getByText('连接正常 · 账号 codehub-user', { exact: true }).waitFor()
  const test = host.calls.find(call => call.action === 'connection.test')!
  checkpoint.equal(test.provider, 'codehub'); checkpoint.equal(test.instance, 'https://g.codehub.example.com/api/v4')
  checkpoint.equal(await page.evaluate('Object.keys(localStorage).filter(key => key.startsWith("icode.enterprise-connection.operation")).length'), 0)
  await dialog.getByRole('button', { name: '验证并保存', exact: true }).click()
  await dialog.waitFor({ state: 'hidden' })
  const write = host.calls.find(call => call.action === 'connection.connect-once')!
  checkpoint.equal(write.provider, 'codehub'); checkpoint.equal(write.expectedInstance, 'https://g.codehub.example.com/api/v4')
  checkpoint.equal(host.calls.filter(call => call.action === 'connection.test').length, 1)
  await page.getByRole('row', { name: /CodeHub/ }).getByLabel('管理配置', { exact: true }).click()
  await page.getByRole('heading', { name: 'CodeHub', exact: true }).waitFor()
  checkpoint.equal(await page.getByRole('row', { name: /g\.codehub\.example\.com/ }).count(), 1)
  checkpoint.equal(await page.evaluate('Object.values(localStorage).some(value => value.includes("codehub-token"))'), false)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('connection test failures stay explicit and never enter the pending write journal', { category: 'unit', reason: 'The read-only test must surface denied hosts and invalid tokens with concrete reasons while connect-once receipts remain untouched.' }, async t => {
  const host = await fixture(false, { connected: false, codehub: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('row', { name: /CodeHub/ }).getByLabel('配置', { exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('API 地址', { exact: true }).fill('https://g.codehub.example.com')
  await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).fill('invalid-test-token')
  await fillConfiguration(page)
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await dialog.getByText('Token 无效或没有该实例的访问权限。', { exact: true }).waitFor()
  await dialog.getByLabel('API 地址', { exact: true }).fill('https://evil.example.com')
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await dialog.getByText('该域名不在企业允许的实例范围内。', { exact: true }).waitFor()
  await dialog.getByLabel('API 地址', { exact: true }).fill('http://g.codehub.example.com')
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await dialog.getByText('请填写 https 开头、路径为空或 /api/v4 的 API 地址', { exact: true }).waitFor()
  checkpoint.equal(host.calls.filter(call => call.action === 'connection.test').length, 2)
  checkpoint.equal(host.calls.some(call => call.action === 'connection.connect-once'), false)
  checkpoint.equal(await page.evaluate('Object.keys(localStorage).filter(key => key.startsWith("icode.enterprise-connection.operation")).length'), 0)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('connection test names capability-disabled instances and falls back to an unexaggerated 503 copy', { category: 'unit', reason: 'connection-system-unavailable (CodeHub not enabled) must not be reported as rate limiting, and a bare 503 fallback must not overstate the cause; unknown errors never read as success.' }, async t => {
  const host = await fixture(false, { connected: false, codehub: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('row', { name: /CodeHub/ }).getByLabel('配置', { exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('API 地址', { exact: true }).fill('https://g.codehub.example.com')
  await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).fill('system-unavailable-test-token')
  await fillConfiguration(page)
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await dialog.getByText('企业尚未启用该系统的连接能力。', { exact: true }).waitFor()
  await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).fill('rate-limited-test-token')
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await dialog.getByText('实例请求受限，请稍后再试。', { exact: true }).waitFor()
  await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).fill('service-down-test-token')
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await dialog.getByText('连接服务暂不可用，请稍后重试。', { exact: true }).waitFor()
  checkpoint.equal(host.calls.filter(call => call.action === 'connection.test').length, 3)
  checkpoint.equal(host.calls.some(call => call.action === 'connection.connect-once'), false)
  checkpoint.equal(await page.evaluate('Object.keys(localStorage).filter(key => key.startsWith("icode.enterprise-connection.operation")).length'), 0)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('a github configuration keeps the deployed address read-only without an editable instance field', { category: 'unit', reason: 'GitHub instances are deployed constants; only user-configurable systems may offer an editable API address.' }, async t => {
  const host = await fixture(false, { connected: false }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('button', { name: '配置', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('GitHub 访问令牌', { exact: true }).waitFor()
  checkpoint.equal(await dialog.getByLabel('系统 API 地址', { exact: true }).isDisabled(), true)
  checkpoint.equal(await dialog.getByLabel('系统 API 地址', { exact: true }).inputValue(), 'https://api.github.com')
  checkpoint.equal(await dialog.getByLabel('API 地址', { exact: true }).count(), 0)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('a codehub configuration whose instance left the allowed hosts is blocked before saving', { category: 'unit', reason: 'Instances outside the current whitelist must be flagged for removal and re-authorization instead of allowing a save.' }, async t => {
  const host = await fixture(false, { codehub: true, staleCodehubInstance: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('button', { name: '管理配置', exact: true }).nth(1).click()
  await page.getByRole('heading', { name: 'CodeHub', exact: true }).waitFor()
  await page.getByRole('button', { name: '管理', exact: true }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('alert').filter({ hasText: '已不在当前允许范围' }).waitFor()
  checkpoint.equal(await dialog.getByRole('button', { name: '验证并保存', exact: true }).isDisabled(), true)
  checkpoint.equal(await dialog.getByRole('button', { name: '测试连接', exact: true }).isEnabled(), true)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('a single-label codehub subdomain stays inside the allowed host pattern and keeps saving enabled', { category: 'unit', reason: 'The client whitelist mirrors the server suffix semantics: one extra label under *.-patterns suffices, so one-character subdomains must not be flagged as outside the range.' }, async t => {
  const host = await fixture(false, { codehub: true, narrowCodehubHost: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('row', { name: /窄名代码库/ }).getByLabel('管理配置', { exact: true }).click()
  await page.getByRole('heading', { name: 'CodeHub', exact: true }).waitFor()
  await page.getByRole('button', { name: '管理', exact: true }).last().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).waitFor()
  checkpoint.equal(await dialog.getByRole('alert').filter({ hasText: '已不在当前允许范围' }).count(), 0, '单字符子域命中 *. 后缀白名单，不判越界')
  await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).fill('narrow-token')
  checkpoint.equal(await dialog.getByRole('button', { name: '验证并保存', exact: true }).isEnabled(), true)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('a management-permission codehub test failure names the Owner/admin gate instead of blaming the token', { category: 'unit', reason: 'connection-project-owner-required is an authorization-scope failure, not an invalid token; the read-only test must map it to its own explicit message.' }, async t => {
  const host = await fixture(false, { connected: false, codehub: true, ownerRequiredTest: true }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('row', { name: /CodeHub/ }).getByLabel('配置', { exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('API 地址', { exact: true }).fill('https://g.codehub.example.com')
  await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).fill('owner-gate-token')
  await dialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await dialog.getByText('仅团队管理员或项目 Owner 可以测试连接。', { exact: true }).waitFor()
  checkpoint.equal(host.calls.some(call => call.action === 'connection.connect-once'), false)
  checkpoint.equal(await page.evaluate('Object.keys(localStorage).filter(key => key.startsWith("icode.enterprise-connection.operation")).length'), 0)
  checkpoint.deepEqual(host.errors, [])
})

for (const [code, address, message] of [
  ['connection-instance-not-allowed', 'https://evil.example.com', '实例域名不在企业允许的范围内'],
  ['connection-instance-invalid', 'https://192.0.2.1', '实例地址无效'],
  ['codehub-access-denied', 'https://g.codehub.example.com', '授权未通过'],
] as const) {
  caseTest(`codehub connect rejection ${code} surfaces its concrete reason and clears only the settled operation`, { category: 'unit', reason: 'Provider and instance rejection codes must map to durable, actionable terminal receipts instead of masked errors.' }, async t => {
    const host = await fixture(false, { connected: false, codehub: true, codehubReject: code }); t.after(() => host.close()); const { page } = host
    await page.goto(`${host.url}/?connections=1`)
    await page.getByRole('row', { name: /CodeHub/ }).getByLabel('配置', { exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('API 地址', { exact: true }).fill(address)
    await dialog.getByLabel('CodeHub 访问令牌', { exact: true }).fill('rejected-codehub-token')
    await fillConfiguration(page)
    await dialog.getByRole('button', { name: '验证并保存', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: message }).waitFor()
    checkpoint.equal((await page.locator('body').innerText()).includes('rejected-codehub-token'), false)
    checkpoint.equal(await page.getByRole('button', { name: '核对原操作', exact: true }).count(), 0)
    checkpoint.equal(host.calls.filter(call => call.action === 'connection.connect-once').length, 1)
    checkpoint.equal(await page.getByLabel('CodeHub 访问令牌', { exact: true }).inputValue(), '')
    checkpoint.equal(await page.evaluate('Object.keys(localStorage).filter(key => key.startsWith("icode.enterprise-connection.operation")).length'), 0)
    checkpoint.deepEqual(host.errors, [])
  })
}

caseTest('explicit repository picker remains available while multi-repository project sources resolve only the selected project entry', { category: 'unit', reason: 'Protects both public picker contributions while separating account repository selection from project-directed source loading.' }, async t => {
  const host = await fixture(); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?repositories=1`)
  await page.getByRole('button', { name: 'org/repo', exact: true }).click()
  const intent = JSON.parse(await page.locator('#intent').innerText())
  checkpoint.equal(intent.type, 'repository.selected'); checkpoint.equal(intent.connectionId, 'connection-a')
  checkpoint.equal(host.calls.filter(call => call.action === 'repository.list').length, 1)
  host.calls.length = 0
  await page.goto(`${host.url}/?multi=1`)
  await page.getByLabel('项目仓库', { exact: true }).click()
  await page.getByText('github.com/org/other', { exact: true }).click()
  await page.getByRole('button', { name: '#7 来自 GitHub 的事项', exact: true }).waitFor()
  const resolved = host.calls.filter(call => call.action === 'repository.resolve')
  checkpoint.equal(resolved.length, 1); checkpoint.equal(resolved[0].projectRepositoryId, 'project-repo-b')
  checkpoint.equal(host.calls.some(call => call.action === 'repository.list'), false)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('connection page and credential dialog fit a narrow viewport in both host themes', { category: 'unit', reason: 'Uses the candidate host CSS and production antd theme to check page overflow, modal controls and theme application in dark and light modes.' }, async t => {
  const host = await fixture(false, { multiple: true }); t.after(() => host.close()); const { page } = host
  await page.setViewportSize({ width: 390, height: 844 })
  for (const theme of ['light', 'dark']) {
    await page.goto(`${host.url}/?connections=1${theme === 'dark' ? '&dark=1' : ''}`)
    await page.getByRole('button', { name: '管理配置', exact: true }).click()
    await page.getByRole('button', { name: '管理', exact: true }).first().waitFor()
    checkpoint.equal(await page.evaluate('document.documentElement.scrollWidth <= innerWidth'), true)
    if (process.env.ICODE_ENTERPRISE_UI_ARTIFACTS) {
      await mkdir(process.env.ICODE_ENTERPRISE_UI_ARTIFACTS, { recursive: true })
      await page.locator('.page-scroll').screenshot({ path: join(process.env.ICODE_ENTERPRISE_UI_ARTIFACTS, `connections-${theme}-narrow.png`), animations: 'disabled' })
    }
    await page.getByRole('button', { name: '管理', exact: true }).first().click()
    const dialog = page.getByRole('dialog')
    await page.waitForFunction(() => { const box = document.querySelector('[role=dialog]')?.getBoundingClientRect(); return Boolean(box && box.x >= 0 && box.right <= innerWidth) })
    const bounds = await dialog.boundingBox()
    checkpoint.equal(Boolean(bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390), true)
    await dialog.getByLabel('GitHub 访问令牌', { exact: true }).fill('typed-only-secret')
    checkpoint.equal(await dialog.getByRole('button', { name: '验证并保存', exact: true }).isEnabled(), true)
    checkpoint.equal(await page.evaluate('document.documentElement.dataset.theme'), theme)
    checkpoint.equal(await dialog.getByRole('button', { name: '验证并保存', exact: true }).evaluate(element => { const style = getComputedStyle(element); return style.color !== style.backgroundColor }), true)
    await page.waitForFunction(() => { const body = document.querySelector('.ant-drawer-body'); for (let node = body; node; node = node.parentElement) if (getComputedStyle(node).opacity !== '1') return false; return Boolean(body) })
    if (process.env.ICODE_ENTERPRISE_UI_ARTIFACTS) await dialog.screenshot({ path: join(process.env.ICODE_ENTERPRISE_UI_ARTIFACTS, `connection-dialog-${theme}-narrow.png`) })
    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    if (process.env.ICODE_ENTERPRISE_UI_ARTIFACTS) {
      await page.setViewportSize({ width: 1280, height: 900 })
      await page.locator('.page-scroll').screenshot({ path: join(process.env.ICODE_ENTERPRISE_UI_ARTIFACTS, `connections-${theme}-desktop.png`), animations: 'disabled' })
      await page.getByRole('button', { name: '管理', exact: true }).first().click()
      await page.waitForFunction(() => { const body = document.querySelector('.ant-drawer-body'); for (let node = body; node; node = node.parentElement) if (getComputedStyle(node).opacity !== '1') return false; return Boolean(body) })
      await page.getByRole('dialog').screenshot({ path: join(process.env.ICODE_ENTERPRISE_UI_ARTIFACTS, `connection-dialog-${theme}-desktop.png`) })
      await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
      await page.getByRole('dialog').waitFor({ state: 'hidden' })
      await page.setViewportSize({ width: 390, height: 844 })
    }
  }
  checkpoint.deepEqual(host.errors, [])
})

caseTest('enterprise identity page configures login and HIS together and tests directory without exposing a secret field', { category: 'unit', reason: 'Drives the real enterprise page and public account contract in Chromium; the independent upstream/PG flow separately verifies the server behavior.' }, async t => {
  const host = await fixture(false, { enterpriseManager: true }); t.after(() => host.close()); const { page } = host
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.goto(`${host.url}/?connections=1`)
  await page.getByRole('tab', { name: '企业身份', exact: true }).click()
  await page.getByRole('button', { name: '配置接入', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '企业身份配置' })
  await dialog.getByLabel('企业名称', { exact: true }).fill('示例企业')
  await dialog.getByRole('checkbox', { name: '启用企业登录', exact: true }).check()
  for (const [label,value] of [['登录应用 ID','mock-teams-client'],['授权地址','http://127.0.0.1:8888/oauth/authorize'],['令牌地址','http://127.0.0.1:8888/oauth/token'],['用户信息地址','http://127.0.0.1:8888/oauth/userinfo']]) await dialog.getByLabel(label, { exact: true }).fill(value)
  await dialog.getByText('身份映射与回调', { exact: true }).click()
  await dialog.getByLabel('登录工号字段（可选）', { exact: true }).fill('employee_number')
  await dialog.getByLabel('登录部门字段（可选）', { exact: true }).fill('department')
  await dialog.getByRole('tab', { name: '人员目录', exact: true }).click()
  await dialog.getByRole('checkbox', { name: '启用 HIS 人员目录', exact: true }).check()
  for (const [label,value] of [['目录应用 ID','mock-his-app'],['企业租户 ID','mock-enterprise'],['目录令牌地址','http://127.0.0.1:8888/iam/auth/token'],['人员查询地址','http://127.0.0.1:8888/hr/v2/projects/mock-his-app/getBatchPersonInfo']]) await dialog.getByLabel(label, { exact: true }).fill(value)
  checkpoint.equal(await dialog.locator('input[type="password"]').count(), 0)
  if (process.env.ICODE_ENTERPRISE_UI_ARTIFACTS) await dialog.screenshot({ path: join(process.env.ICODE_ENTERPRISE_UI_ARTIFACTS, 'enterprise-identity-editor.png') })
  await dialog.getByRole('button', { name: '保存配置', exact: true }).click()
  await page.getByText('企业配置已生效', { exact: true }).waitFor()
  await page.getByRole('heading', { name: '示例企业', exact: true }).waitFor()
  const save = host.calls.find(call => call.action === 'enterprise' && (call.input as { action?: string }).action === 'save')!.input as Record<string, any>
  checkpoint.equal(save.expectedRevision, 0); checkpoint.match(save.operationId, /^[a-f0-9-]{36}$/)
  checkpoint.equal(save.config.login.clientId, 'mock-teams-client'); checkpoint.equal(save.config.directory.provider, 'his')
  checkpoint.equal(save.config.login.employeeNumberClaim, 'employee_number'); checkpoint.equal(save.config.login.departmentClaim, 'department')
  checkpoint.equal(save.config.directory.subjectClaim, 'uid'); checkpoint.equal(save.config.directory.employeeNumberClaim, 'employee_number')
  await page.getByLabel('测试工号', { exact: true }).fill('30010001')
  await page.getByRole('button', { name: '查询测试', exact: true }).click()
  await page.getByText('查询通过', { exact: true }).waitFor()
  await page.getByText('张三', { exact: true }).waitFor()
  if (process.env.ICODE_ENTERPRISE_UI_ARTIFACTS) await page.locator('.page-scroll').screenshot({ path: join(process.env.ICODE_ENTERPRISE_UI_ARTIFACTS, 'enterprise-identity.png') })
  checkpoint.equal(host.calls.filter(call => call.action === 'enterprise' && (call.input as { action?: string }).action === 'check').length, 1)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('ordinary users see enterprise identity status without configuration or directory test controls', { category: 'unit', reason: 'Checks the real enterprise page honors server-owned enterprise administration instead of reusing team arbitration or personal connection permissions.' }, async t => {
  const host = await fixture(); t.after(() => host.close())
  await host.page.goto(`${host.url}/?connections=1`)
  await host.page.getByRole('tab', { name: '企业身份', exact: true }).click()
  await host.page.getByText('本地账号', { exact: true }).waitFor()
  checkpoint.equal(await host.page.getByRole('button', { name: '配置接入', exact: true }).count(), 0)
  checkpoint.equal(await host.page.getByRole('button', { name: '查询测试', exact: true }).count(), 0)
  checkpoint.deepEqual(host.errors, [])
})

caseTest('enterprise identity remains available without a team and switching tabs withdraws team assistant authority', { category: 'unit', reason: 'Uses the real state runtime and page publisher to protect the enterprise/team scope split and the lifetime of native assistant actions.' }, async t => {
  const host = await fixture(false, { enterpriseManager: true, canManage: false }); t.after(() => host.close()); const { page } = host
  await page.goto(`${host.url}/?connections=1&no-team=1`)
  await page.getByText('请先选择团队', { exact: true }).waitFor()
  checkpoint.equal(host.calls.some(call => call.action === 'connection.list'), false)
  await page.getByRole('tab', { name: '企业身份', exact: true }).click()
  await page.getByRole('button', { name: '配置接入', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '企业身份配置' })
  await dialog.getByLabel('企业名称', { exact: true }).fill('独立于团队的企业配置')
  checkpoint.equal(await page.getByRole('tab', { name: '业务系统', exact: true }).isDisabled(), true)
  await page.evaluate('window.selectEnterpriseTeam("team-a")')
  checkpoint.equal(await dialog.getByLabel('企业名称', { exact: true }).inputValue(), '独立于团队的企业配置')
  await dialog.getByRole('button', { name: /^取\s*消$/ }).click()
  await page.getByRole('tab', { name: '业务系统', exact: true }).click()
  await page.getByRole('button', { name: '管理配置', exact: true }).waitFor()
  await page.waitForFunction('window.enterpriseAssistantSnapshot().status === "ready"')
  checkpoint.equal(await page.evaluate('window.enterpriseAssistantSnapshot().value.object.input.target.teamId'), 'team-a')
  await page.getByRole('tab', { name: '企业身份', exact: true }).click()
  await page.getByRole('button', { name: '配置接入', exact: true }).waitFor()
  await page.waitForFunction('window.enterpriseAssistantSnapshot().status !== "ready"')
  checkpoint.equal(host.calls.some(call => call.action === 'connection.connect-once'), false)
  checkpoint.deepEqual(host.errors, [])
})
