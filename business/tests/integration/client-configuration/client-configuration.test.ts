// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import { packClientConfiguration } from '../../../foundation/client-configuration/pack.js'
import { packPlugin } from '../../../../engineering/release/build/plugin.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { startUiServer } from '../../../../framework/client/gateway/src/server.js'
import type { BundleArtifact } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { environmentFixture } from '../../../../framework/tests/support/client/environment-fixture.js'
import { prepareClientStartup } from '../../../../framework/client/application/src/prepare-startup.js'
import { clientStartupConfiguration } from '../../../../framework/client/application/src/startup-configuration.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'

async function fixture(realAccount = false) {
  const f = await environmentFixture('prod')
  if (realAccount) await installClientPlatformFixture(f.dataDir, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  const records: TelemetryRecord[] = []
  const credential = 'configuration-test-secret'
  const core = await startCore({ credential, dataDir: f.dataDir, recordTelemetry: record => records.push(record) })
  const headers = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
  const request = async (path: string, body: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(`http://127.0.0.1:${core.port}${path}`, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) })
    return { status: response.status, value: await response.json() }
  }
  const apply = async (artifact: BundleArtifact, name: string) => {
    const directory = join(f.root, name)
    await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(artifact.manifest))
    for (const [file, text] of Object.entries(artifact.files)) await writeFile(join(directory, file), text)
    const result = await request('/api/bundles/apply', { manifest: artifact.manifest, artifactPath: directory })
    assert.equal(result.status, 200, JSON.stringify(result.value))
  }
  try {
    if (realAccount) {
      const packedAccount = await packPlugin({ module: resolve('business/foundation/account-access/pack.ts'), exportName: 'packAccountAccess' }, '1.1.0', join(f.root, 'account.artifact.json'))
      assert.ok('manifest' in packedAccount.artifact)
      await apply(packedAccount.artifact, 'account')
    } else await apply({ manifest: { id: 'account-access', version: '1.1.0', hostApi: '4', uiApi: '2', contributions: [{ id: 'gate', slot: 'startup', title: '登录门桩' }], business: 'business.js', contract: 'contract.js', ui: 'ui.js', pluginScope: { layer: 'platform', id: 'account-access' } }, files: {
      'business.js': "export const version='1.1.0';let account=null;const shellAccount={userId:'shell-user',username:'shell-user'};export default ctx=>ctx.provide('account-access',{version,health:()=>true,call:(input,_callPlugin,caller)=>{if(input.action==='login')account={userId:'test-user',username:'test-user'};if(input.action==='logout')account=null;if(input.action==='status'&&!caller)return {available:true,account:account??shellAccount};return {available:true,account}}})",
      'contract.js': 'export {};',
      'ui.js': "export const version='1.1.0';export const uiApi='2';export default function(ctx,config){config.register({id:'gate',slot:'startup',title:'登录门桩'})}export function mount(container,context){if(context.continue)setTimeout(()=>context.continue(),0)}",
    } }, 'account')
    const authored = await packClientConfiguration('1.0.0', join(f.root, 'authored.artifact.json'))
    const packed = await packPlugin({ module: resolve('business/foundation/client-configuration/pack.ts'), exportName: 'packClientConfiguration' }, '1.0.0', join(f.root, 'configuration.artifact.json'))
    assert.equal(packed.role, 'client')
    if (packed.role !== 'client') throw new Error('expected client artifact')
    assert.deepEqual(packed.artifact.files, authored.files)
    assert.equal(packed.artifact.manifest.sourceKind, 'teams')
    assert.equal((packed.artifact.manifest as typeof packed.artifact.manifest & { clientInstall: { default: boolean } }).clientInstall.default, true)
    await apply(packed.artifact, 'configuration')
    const browser = { 'x-icode-browser-session': 'a'.repeat(43), 'x-icode-browser-expires': String(Date.now() + 60_000) }
    const call = (body: unknown, authenticated = true) => request('/api/bundles/client-configuration/call', body, authenticated ? browser : {})
    return { ...f, core, records, credential, request, call, apply, artifact: packed.artifact, close: async () => { await core.close(); await f.cleanup() } }
  } catch (error) { await core.close(); await f.cleanup(); throw error }
}

caseTest('foundation client configuration loads as a Native plugin and saves only its own configuration with observable validation', {
  category: 'unit', reason: 'Real Core and isolated plugin Worker with a controlled account dependency verify manifest admission, persistence and rejection boundaries without a Service.', timeout: 30_000,
}, async () => {
  const f = await fixture()
  try {
    const before = await readFile(f.file, 'utf8')
    const read = await f.call({ action: 'read' })
    assert.equal(read.status, 200)
    const input = { action: 'save', revision: read.value.result.revision, serverUrl: 'https://new.example', businessUrl: 'https://new.example' }
    assert.equal((await f.call(input, false)).status, 400)
    assert.equal((await f.call({ ...input, serverUrl: 'http://remote.example' })).status, 400)
    assert.equal((await f.call({ ...input, credential: 'unexpected' })).status, 400)
    await f.request('/api/bundles/account-access/call', { action: 'login' })
    assert.equal((await f.call(input)).status, 400)
    await f.request('/api/bundles/account-access/call', { action: 'logout' })
    const saved = await f.call(input)
    assert.equal(saved.status, 200, JSON.stringify(saved.value))
    assert.deepEqual(saved.value.result.saved, { serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
    assert.equal(await readFile(f.file, 'utf8'), before)
    assert.equal((await f.call(input)).status, 400)
    const publicState = JSON.stringify((await f.call({ action: 'read' })).value)
    assert.ok(!publicState.includes('secret'))
    assert.deepEqual(JSON.parse(await readFile(f.configuration, 'utf8')), { schema: 1, serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
    assert.ok(f.records.some(record => record.name === 'client.configuration.save' && record.status === 'ok'))
    assert.ok(f.records.some(record => record.name === 'client.configuration.save' && record.status === 'error'))
    await writeFile(f.configuration, 'malformed-private-token')
    const corrupt = await f.call({ action: 'read' })
    assert.equal(corrupt.status, 400)
    assert.ok(!JSON.stringify(corrupt.value).includes('malformed-private-token'))
  } finally { await f.close() }
})

caseTest('configuration plugin and startup Workers reject existing empty configuration files', {
  category: 'unit', reason: 'Real plugin calls, startup Workers and the formal startup entry distinguish absent files from corrupt files without overwriting persisted data.', timeout: 30_000,
}, async () => {
  const f = await fixture(true)
  try {
    const before = await readFile(f.file, 'utf8')
    const unconfigured = await f.call({ action: 'read' })
    assert.equal(unconfigured.status, 200)
    assert.equal(unconfigured.value.result.saved, undefined)
    const input = { dataDir: f.dataDir, businessUrl: 'https://old.example', nodeId: 'old-node', pending: false }
    assert.equal(await clientStartupConfiguration.read({ ...input, validate: true }), undefined)
    await mkdir(join(f.dataDir, 'plugins/client-configuration/data'), { recursive: true })
    for (const text of ['', ' \n\t', 'malformed-private-token']) {
      await writeFile(f.configuration, text)
      const read = await f.call({ action: 'read' })
      assert.equal(read.status, 400)
      assert.match(read.value.error, /客户端配置文件无效/)
      assert.ok(!JSON.stringify(read.value).includes('malformed-private-token'))
      const save = await f.call({ action: 'save', revision: unconfigured.value.result.revision, serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
      assert.equal(save.status, 400)
      assert.match(save.value.error, /客户端配置文件无效/)
      for (const validate of [false, true]) await assert.rejects(clientStartupConfiguration.read({ ...input, validate }), /客户端配置文件无效/)
      await assert.rejects(prepareClientStartup(f.root, 'prod', { stopped: async () => true }), /客户端配置文件无效/)
      assert.equal(await readFile(f.configuration, 'utf8'), text)
      assert.equal(await readFile(f.file, 'utf8'), before)
    }
    await rm(f.configuration)
    assert.deepEqual((await f.call({ action: 'read' })).value.result, unconfigured.value.result)
    assert.equal(await clientStartupConfiguration.read({ ...input, validate: true }), undefined)
    assert.deepEqual(await prepareClientStartup(f.root, 'prod'), {})
    assert.equal(await readFile(f.file, 'utf8'), before)
  } finally { await f.close() }
})

caseTest('client startup validates saved configuration through the real configuration and account Workers', {
  category: 'unit', reason: 'Real packed foundational plugins and the startup host verify persisted login rejection, selective loading and environment application without external services or OS mutations.', timeout: 30_000,
}, async () => {
  const f = await fixture(true)
  try {
    await f.apply({ manifest: { id: 'startup-unrelated', version: '1.0.0', hostApi: '4', contributions: [], business: 'business.js', contract: 'contract.js' }, files: {
      'business.js': "export const version='1.0.0';export default (ctx,config)=>{if(config.lifecycle==='installation-validation')throw new Error('unrelated plugin must stay stopped');ctx.provide('startup-unrelated',{version,health:()=>true,call:()=>true})}",
      'contract.js': 'export {};',
    } }, 'unrelated')
    const read = await f.call({ action: 'read' })
    assert.equal((await f.call({ action: 'save', revision: read.value.result.revision, serverUrl: 'https://new.example', businessUrl: 'https://new.example' })).status, 200)
    assert.equal((await f.call({ action: 'prepare-startup' })).status, 400, 'a live browser cannot invoke the stopped-client startup protocol')
    await f.core.close()
    const before = await readFile(f.file, 'utf8')
    await writeFile(f.session, 'malformed-private-token')
    await assert.rejects(prepareClientStartup(f.root, 'prod', { stopped: async () => true }), error => {
      assert.match(String(error), /invalid stored business identity/)
      assert.ok(!String(error).includes('malformed-private-token'))
      return true
    })
    assert.equal(await readFile(f.file, 'utf8'), before)
    await writeFile(f.session, JSON.stringify({ businessUrl: 'https://old.example', username: 'test.user', session: { userId: 'user', accessToken: 'a'.repeat(43), refreshToken: 'b'.repeat(43) } }))
    await assert.rejects(prepareClientStartup(f.root, 'prod', { stopped: async () => true }), /退出/)
    assert.equal(await readFile(f.file, 'utf8'), before)
    await writeFile(f.session, JSON.stringify({ businessUrl: 'https://old.example', session: null }))
    const effective = await prepareClientStartup(f.root, 'prod', { stopped: async () => true })
    assert.equal(effective.ICODE_SERVER_URL, 'https://new.example')
    assert.equal(effective.ICODE_BUSINESS_URL, 'https://new.example')
    assert.equal(effective.ICODE_NODE_CREDENTIAL, undefined)
    assert.equal(effective.ICODE_LOCAL_CREDENTIAL, 'local-secret')
    assert.match(effective.ICODE_PENDING_NODE_CREDENTIAL, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(JSON.parse(await readFile(f.configuration, 'utf8')).serverUrl, 'https://new.example')
  } finally { await f.close() }
})

caseTest('startup validation surfaces corrupted account identity instead of hiding the optional account bundle', {
  category: 'unit', reason: 'Startup validation must report the dependency\'s persisted identity failure even when the dependency is an optional plugin.', timeout: 30_000,
}, async () => {
  const f = await fixture(true)
  try {
    const read = await f.call({ action: 'read' })
    assert.equal((await f.call({ action: 'save', revision: read.value.result.revision, serverUrl: 'https://new.example', businessUrl: 'https://new.example' })).status, 200)
    await f.core.close()
    await writeFile(f.session, 'malformed-private-token')
    await assert.rejects(clientStartupConfiguration.read({ dataDir: f.dataDir, businessUrl: 'https://new.example', nodeId: 'old-node', pending: false, validate: true }), /invalid stored business identity/)
  } finally { await f.close() }
})

caseTest('foundation client configuration contributes a settings page through the Shell and preserves edits after save failure', {
  category: 'unit', reason: 'Chromium with real Shell, Gateway, Core and plugin artifact verifies standard settings admission, confirmation and deferred save without OS service actions.', timeout: 60_000,
}, async () => {
  const f = await fixture()
  const previous = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = f.credential
  const gateway = startUiServer(0, `http://127.0.0.1:${f.core.port}`, { installRoot: f.root, dataDir: f.dataDir })
  await once(gateway, 'listening')
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${(gateway.address() as { port: number }).port}/#settings`)
    const personal = page.getByRole('navigation', { name: '个人信息导航' })
    await personal.locator('summary').click()
    await personal.getByRole('link', { name: '本地客户端环境', exact: true }).click()
    await page.getByText('当前配置已生效。', { exact: true }).waitFor()
    const service = page.getByLabel('服务地址', { exact: true })
    assert.ok(await service.isVisible())
    assert.ok(await page.getByLabel('控制服务地址', { exact: true }).isHidden())
    assert.ok(await page.getByLabel('业务服务地址', { exact: true }).isHidden())
    await service.fill('https://new.example/path')
    await page.getByRole('button', { name: '保存配置', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '不能包含账号' }).waitFor()
    await service.fill('https://new.example')
    await page.getByRole('button', { name: '保存配置', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    assert.equal((await f.call({ action: 'read' })).value.result.saved, undefined)
    await f.request('/api/bundles/account-access/call', { action: 'login' })
    await page.getByRole('button', { name: '保存配置', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '保存配置' }).click()
    await page.getByRole('alert').filter({ hasText: '退出当前账号' }).waitFor()
    assert.equal(await service.inputValue(), 'https://new.example')
    await f.request('/api/bundles/account-access/call', { action: 'logout' })
    const before = await readFile(f.file, 'utf8')
    await page.getByRole('button', { name: '保存配置', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: '保存配置' }).click()
    await page.getByText('配置已保存，手动重启客户端后生效。', { exact: true }).waitFor()
    assert.equal(await readFile(f.file, 'utf8'), before)
    await page.reload()
    await page.getByText('配置已保存，手动重启客户端后生效。', { exact: true }).waitFor()
    assert.equal(await service.inputValue(), 'https://new.example')
    assert.deepEqual((await f.call({ action: 'read' })).value.result.saved, { serverUrl: 'https://new.example', businessUrl: 'https://new.example' })
  } finally {
    await browser.close(); gateway.closeAllConnections(); await new Promise<void>(done => gateway.close(() => done())); await gateway.closeTrace(); await f.close()
    if (previous === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previous
  }
})

caseTest('foundation client configuration preserves separate addresses and explicitly switches to a shared address', {
  category: 'unit', reason: 'Chromium with real packed plugin state verifies split-address round trips, mode changes and source preview read-only admission.', timeout: 60_000,
}, async () => {
  const f = await fixture()
  const previous = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = f.credential
  const gateway = startUiServer(0, `http://127.0.0.1:${f.core.port}`, { installRoot: f.root, dataDir: f.dataDir })
  const preview = startUiServer(0, `http://127.0.0.1:${f.core.port}`, { dataDir: f.dataDir })
  await Promise.all([once(gateway, 'listening'), once(preview, 'listening')])
  const browser = await launchTestBrowser()
  try {
    const read = await f.call({ action: 'read' })
    const saved = { serverUrl: 'https://control.example', businessUrl: 'https://business.example' }
    assert.equal((await f.call({ action: 'save', revision: read.value.result.revision, ...saved })).status, 200)
    const page = await browser.newPage()
    const open = async (port: number) => {
      await page.goto(`http://127.0.0.1:${port}/#settings`)
      const personal = page.getByRole('navigation', { name: '个人信息导航' })
      await personal.locator('summary').click()
      await personal.getByRole('link', { name: '本地客户端环境', exact: true }).click()
    }
    await open((gateway.address() as { port: number }).port)
    await page.getByText('配置已保存，手动重启客户端后生效。', { exact: true }).waitFor()
    const service = page.getByLabel('服务地址', { exact: true })
    const separate = page.getByRole('checkbox', { name: '分别配置控制服务和业务服务', exact: true })
    const control = page.getByLabel('控制服务地址', { exact: true })
    const business = page.getByLabel('业务服务地址', { exact: true })
    assert.ok(await separate.isChecked())
    assert.ok(await service.isHidden())
    assert.equal(await control.inputValue(), saved.serverUrl)
    assert.equal(await business.inputValue(), saved.businessUrl)
    const save = async () => {
      await page.getByRole('button', { name: '保存配置', exact: true }).click()
      const response = page.waitForResponse(value => value.url().endsWith('/api/bundles/client-configuration/call') && value.request().method() === 'POST')
      await page.getByRole('dialog').getByRole('button', { name: '保存配置' }).click()
      assert.equal((await response).status(), 200)
      await page.getByText('配置已保存，手动重启客户端后生效。', { exact: true }).waitFor()
    }
    await save()
    assert.deepEqual((await f.call({ action: 'read' })).value.result.saved, saved)
    await business.fill('https://other-business.example')
    await save()
    await page.reload()
    await page.getByText('配置已保存，手动重启客户端后生效。', { exact: true }).waitFor()
    assert.ok(await separate.isChecked())
    assert.equal(await control.inputValue(), saved.serverUrl)
    assert.equal(await business.inputValue(), 'https://other-business.example')
    await separate.uncheck()
    assert.ok(await service.isVisible())
    assert.equal(await service.inputValue(), saved.serverUrl)
    assert.ok(await control.isDisabled())
    assert.ok(await business.isDisabled())
    await service.fill('https://shared.example')
    await save()
    assert.deepEqual((await f.call({ action: 'read' })).value.result.saved, { serverUrl: 'https://shared.example', businessUrl: 'https://shared.example' })
    await page.reload()
    await page.getByText('配置已保存，手动重启客户端后生效。', { exact: true }).waitFor()
    assert.equal(await service.inputValue(), 'https://shared.example')
    assert.ok(await control.isHidden())
    await page.getByText('高级设置', { exact: true }).click()
    await separate.check()
    assert.equal(await control.inputValue(), 'https://shared.example')
    assert.equal(await business.inputValue(), 'https://shared.example')
    assert.ok(await service.isDisabled())
    await open((preview.address() as { port: number }).port)
    await page.getByText('开发预览由启动器管理配置，本页只读。', { exact: true }).waitFor()
    assert.ok(await service.isDisabled())
    assert.ok(await page.getByRole('button', { name: '保存配置', exact: true }).isDisabled())
    await page.getByText('高级设置', { exact: true }).click()
    assert.ok(await separate.isDisabled())
    assert.ok(await control.isDisabled())
    assert.ok(await business.isDisabled())
  } finally {
    await browser.close()
    for (const server of [gateway, preview]) {
      server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await server.closeTrace()
    }
    await f.close()
    if (previous === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previous
  }
})

caseTest('client configuration CLI exposes only read and preserves the browser-session guard for save', {
  category: 'unit', reason: 'Verifies read-only client-config CLI contribution in manifest and Core /api/cli/execute while keeping save strictly browser-session gated.', timeout: 30_000,
}, async () => {
  const { clientConfigCliContributions, executeClientConfigCli } = await import('../../../foundation/client-configuration/src/client/cli.js')
  const { checkedCliContributions } = await import('../../../../framework/shared/plugin-validation/cli-contribution.js')
  const checked = checkedCliContributions(clientConfigCliContributions)
  assert.equal(checked.length, 1)
  assert.equal(checked[0]!.id, 'client-config-read')
  assert.equal(checked[0]!.action, 'client-config-cli.read')
  assert.equal(checked[0]!.effect, 'read')

  let readCalls = 0
  const rejectedSave = await executeClientConfigCli({ action: 'client-config-cli.save', values: {} }, async () => { readCalls++; return {} })
  assert.equal(rejectedSave.status, 'rejected')
  assert.equal(rejectedSave.error.code, 'invalid-input')
  const rejectedExtra = await executeClientConfigCli({ action: 'client-config-cli.read', values: { unexpected: 'x' } }, async () => { readCalls++; return {} })
  assert.equal(rejectedExtra.status, 'rejected')
  assert.equal(readCalls, 0)

  const f = await fixture()
  try {
    assert.equal(f.artifact.manifest.cliCommands?.length, 1)
    const commandsRes = await fetch(`http://127.0.0.1:${f.core.port}/api/cli/commands`, { headers: { authorization: `Bearer ${f.credential}` } })
    assert.equal(commandsRes.status, 200)
    const commandsBody = await commandsRes.json() as { commands: Array<{ componentId: string; id: string; effect: string }> }
    const configCommands = commandsBody.commands.filter(item => item.componentId === 'client-configuration')
    assert.deepEqual(configCommands.map(item => ({ id: item.id, effect: item.effect })), [{ id: 'client-config-read', effect: 'read' }])

    const execRead = await f.request('/api/cli/execute', { componentId: 'client-configuration', commandId: 'client-config-read', values: {} })
    assert.equal(execRead.status, 200)
    assert.equal(execRead.value.result.status, 'ok')
    assert.equal(typeof execRead.value.result.value.revision, 'string')
    assert.equal(execRead.value.result.value.saved, undefined)

    const execSave = await f.request('/api/cli/execute', { componentId: 'client-configuration', commandId: 'client-config-save', values: {} })
    assert.notEqual(execSave.status, 200)
    const directNoBrowser = await f.call({ action: 'save', revision: execRead.value.result.value.revision, serverUrl: 'https://new.example', businessUrl: 'https://new.example' }, false)
    assert.equal(directNoBrowser.status, 400)
  } finally {
    await f.close()
  }
})
