// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { resolveOperationOwner } from '../../../domain/agent-adapter-icode/src/client/installation-path.js'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { build } from 'esbuild'
import { launchTestBrowser, assertLocatorValue, assertLocatorAttribute, assertLocatorEnabled, assertLocatorInnerText, assertLocatorText, assertLocatorVisible, assertLocatorCount, assertLocatorDisabled, assertLocatorHidden } from '../../../../engineering/testing/browser.js'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { uiCss } from '../../../../framework/client/gateway/src/server.js'
import { createFeedback } from '../../../foundation/agent-management/contracts/feedback.js'
import type { ChrysResource } from '@icode-teams/internal-agent-domain/chrys-configuration'
import type { ChrysProcessBlocker, ChrysRuntimeStatus } from '../../../domain/agent-adapter-icode/src/shared/chrys.js'
import { waitFor } from '../../../../engineering/testing/async.js'

caseTest('Transient feedback expires once and replacing it preserves the latest message', {
  category: 'unit', reason: 'The shared presentation timer must never hide a newer error, progress message or replacement success.',
}, t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const abort = new AbortController(), messages: string[] = []
  const show = createFeedback(message => messages.push(message), abort.signal)
  try {
    show('读取成功', 'transient')
    t.mock.timers.tick(4_999)
    assert.deepEqual(messages, ['读取成功'])
    t.mock.timers.tick(1)
    assert.deepEqual(messages, ['读取成功', ''])
    show('旧成功', 'transient')
    t.mock.timers.tick(3_000)
    show('新成功', 'transient')
    t.mock.timers.tick(2_000)
    assert.equal(messages.at(-1), '新成功')
    t.mock.timers.tick(3_000)
    assert.equal(messages.at(-1), '')
    for (const persistent of ['读取失败', '正在保存', '已保存 · 生效未确认']) {
      show('保存成功', 'transient')
      t.mock.timers.tick(4_000)
      show(persistent)
      t.mock.timers.tick(10_000)
      assert.equal(messages.at(-1), persistent)
    }
    show('已复制', 'transient')
    show('')
    const count = messages.length
    t.mock.timers.tick(10_000)
    assert.equal(messages.length, count, 'manual dismissal cancels the scheduled render')
  } finally { abort.abort(); t.mock.timers.reset() }
})

caseTest('Disposed feedback never renders from a pending timeout or a late async result', {
  category: 'unit', reason: 'Unmounting Agent panels must release their pending timer and ignore subsequent callbacks.',
}, t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const abort = new AbortController(), messages: string[] = []
  const show = createFeedback(message => messages.push(message), abort.signal)
  try {
    show('已接入', 'transient')
    abort.abort()
    t.mock.timers.tick(10_000)
    show('迟到的结果', 'transient')
    assert.deepEqual(messages, ['已接入'])
    const stopped = createFeedback(message => messages.push(message), abort.signal)
    stopped('已卸载页面')
    assert.deepEqual(messages, ['已接入'])
  } finally { t.mock.timers.reset() }
})

caseTest('Agent configuration feedback expires, dismisses manually and retains errors and pending reads', {
  category: 'unit', reason: 'The real common configuration editor is exercised with a browser clock and controlled source reads; no native configuration or business state is changed.', timeout: 30_000,
}, async () => {
  const compiled = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import {mountConfigurationEditor} from './business/foundation/agent-management/src/client/ui/configuration-editor.ts';
    window.fail=false;window.hold=false;
    const resource={id:'model',name:'Model',scope:'user'};
    const port={target:'fixture',categories:['model'],async list(){if(window.fail)throw Error('fixture read failed');if(window.hold)await new Promise(resolve=>{window.releaseRead=resolve});return [resource]},async read(){return {resource,content:'saved',revision:'r1',format:'text'}},groups(){return []},validate(){}};
    window.controller=mountConfigurationEditor(document.querySelector('main'),{signal:new AbortController().signal,setDirty(){}},port,()=>{throw Error('unexpected native editor')});window.controller.selectCategory('model');
  ` }, bundle: true, write: false, format: 'iife', platform: 'browser' })
  const browser = await launchTestBrowser()
  try {
    const page = await browser.newPage()
    await page.setContent('<main></main>')
    await page.clock.install({ time: new Date('2026-12-04T00:00:00Z') })
    await page.clock.pauseAt(new Date('2026-12-04T00:00:01Z'))
    await page.addScriptTag({ content: compiled.outputFiles[0].text })
    const message = page.locator('[data-status-message]'), status = page.locator('[data-status]')
    const reload = async () => {
      await page.getByRole('button', { name: '读取配置', exact: true }).click()
      await page.waitForFunction(() => document.querySelector('[data-status-message]')?.textContent?.startsWith('配置 1 项'))
    }
    await page.waitForFunction(() => document.querySelector('[data-status-message]')?.textContent?.startsWith('配置 1 项'))
    await page.clock.fastForward(4_999)
    assert.equal(await status.isVisible(), true)
    await page.clock.fastForward(1)
    assert.equal(await status.isVisible(), false)
    await reload()
    await page.clock.fastForward(3_000)
    await page.getByRole('button', { name: '关闭提示', exact: true }).click()
    assert.equal(await status.isVisible(), false)
    await page.clock.fastForward(1_000)
    await reload()
    await page.clock.fastForward(1_000)
    assert.equal(await status.isVisible(), true, 'the dismissed message cannot close the replacement')
    await page.evaluate('window.fail=true')
    await page.getByRole('button', { name: '读取配置', exact: true }).click()
    await page.getByText('fixture read failed', { exact: false }).waitFor()
    await page.clock.fastForward(10_000)
    await assertLocatorInnerText(message, /fixture read failed/)
    assert.equal(await status.isVisible(), true)
    await page.evaluate('window.fail=false;window.hold=true')
    await page.getByRole('button', { name: '读取配置', exact: true }).click()
    await page.waitForFunction('typeof window.releaseRead === "function"')
    await page.clock.fastForward(10_000)
    await assertLocatorInnerText(message, /读取中/)
    await page.evaluate('window.hold=false;window.releaseRead()')
    await page.waitForFunction(() => document.querySelector('[data-status-message]')?.textContent?.startsWith('配置 1 项'))
    await page.clock.fastForward(5_000)
    assert.equal(await status.isVisible(), false)
    await reload()
    await page.evaluate('window.controller.dispose()')
    await page.clock.fastForward(10_000)
    assert.equal(await page.locator('main').innerHTML(), '')
  } finally { await browser.close() }
})

const entryA = '/test/chrys-a'
const entryB = '/test/chrys-b'
const installation = (entry: string) => ({ entry, target: entry, method: 'pyapp' as 'pyapp' | 'external' | 'teams-legacy', owner: 'test', version: '1.0.0', paths: { config: { path: '/test/config', confidence: 'verified' as const }, sessionRoot: { path: '/test/sessions', confidence: 'verified' as const } } })
const initial = (): ChrysRuntimeStatus => ({ installed: true, version: '1.0.0', versionKnown: true, platform: 'macos-aarch64', launch: { mode: 'terminal', hostname: 'test-device', user: 'test', cwd: '/test' }, discovery: { state: 'multiple', selected: entryA, installations: [installation(entryA), installation(entryB)] } })
let cachedBaseAgentModules: Promise<Array<[string, string]>> | undefined
function getBaseAgentModules() {
  cachedBaseAgentModules ??= (async () => {
    const entries: Array<[string, string]> = []
    for (const [id, directory] of [['chrys', 'agent-adapter-icode'], ['codex', 'agent-adapter-codex'], ['opencode', 'agent-adapter-opencode'], ['pi', 'agent-adapter-pi']] as const) {
      const compiled = await build({ entryPoints: [`business/domain/${directory}/src/client/ui/index.ts`], bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } })
      entries.push([id, compiled.outputFiles[0].text])
    }
    return entries
  })()
  return cachedBaseAgentModules
}
let cachedAgentMainBundle: Promise<string> | undefined
function getAgentMainBundle() {
  cachedAgentMainBundle ??= build({ stdin: { contents: "import {mount} from './business/foundation/agent-management/src/client/ui/index.ts';import {browserObservation} from './observability/telemetry/src/adapters/browser/telemetry.ts';window.unmountAgent=mount(document.querySelector('main'),{observation:browserObservation,contributionId:'test',device:'local',preview:false,signal:new AbortController().signal,setDirty(value){document.body.dataset.dirty=String(value)},reportError(error){throw error}})", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', platform: 'browser', define: { BUNDLE_VERSION: '"test"' } }).then(res => res.outputFiles[0].text)
  return cachedAgentMainBundle
}
async function fixture(runtime = initial(), extraProviders = 0, codexFixture = false, holdInventory = false, holdOpenCodeSummary = false, holdNativeSkills = false, holdUpdate = false, remoteTools = false) {
  let releaseCodexSkill!: () => void
  const codexSkillGate = new Promise<void>(resolve => { releaseCodexSkill = resolve })
  const codexSkillControl = { hold: false }
  let releaseUpdate!: () => void
  const updateGate = new Promise<void>(resolve => { releaseUpdate = resolve })
  let releaseNativeSkills!: () => void, nativeSkillsArrived!: () => void
  const nativeSkillGate=new Promise<void>(resolve=>{releaseNativeSkills=resolve}),nativeSkillArrival=new Promise<void>(resolve=>{nativeSkillsArrived=resolve})
  let releaseSummary!: () => void
  const summaryGate = new Promise<void>(resolve => { releaseSummary = resolve })
  let releaseInventory!: () => void
  const inventoryGate = new Promise<void>(resolve => { releaseInventory = resolve })
  const requests: Array<Record<string, unknown>> = [], brokerRequests: Array<Record<string, unknown>> = []
  const directories: Record<string, string> = holdInventory ? { [JSON.stringify(['chrys', entryA])]: '/test/saved-project' } : {}
  const recentDirectories: Record<string, string[]> = Object.fromEntries(Object.entries(directories).map(([key, cwd]) => [key, [cwd]]))
  const configDocuments = new Map(['Code', 'Explore', 'General', 'Plan', 'QA'].map(name => [`agent:${name}`, { content: JSON.stringify({ name, instructions: 'Original', model: { profile_id: '' } }), revision: 'a'.repeat(64) }]))
  configDocuments.set('model:test-model', { content: JSON.stringify({ id: 'test-model', name: 'Test model', provider: 'openai', model_id: 'example', api_key: '***' }), revision: 'b'.repeat(64) })
  let notifyUninstallHeld!: () => void
  const uninstallHeldGate = new Promise<void>(resolve => { notifyUninstallHeld = resolve })
  let skillDetailCache: ChrysResource[] | undefined
  const control = { runtime, completePlan: undefined as ChrysProcessBlocker[] | undefined, finishingUpgrade: false, oldAttachment: false, statusOffline: false, cacheSkillDetails: false, skills: [] as ChrysResource[], failInventory: false, failMcp: false, rejectDirectory: false, unreadable: false, catalogFailed: false, catalogError: 'test catalog failure', codexDiscoveryFailed: false, codexInspectVersion: '0.153.0', codexInspectTarget: '/test/bin/codex', codexInspectRoot: '/test/.codex', openCodeVersion:'2.0.9', emptyModels:false, openCodeAvailable: holdOpenCodeSummary, failOpenCodeSummary: false, releaseVersion: '1.1.0', terminal: 'terminal', codexInstallations: [] as Array<Record<string, unknown>>, installCompletes: false, dropUpgradeReply: false, taskReadFails: false, locateFails: false, attachFails: false, uninstallFails: false, holdUninstall: false, uninstallHeld: false, uninstallHeldGate, releaseUninstall: undefined as (() => void) | undefined, removed: [] as string[], attached: [] as string[] }
  const piProbe = { timeout: false }
  const modelRead = { gate: undefined as Promise<void> | undefined }
  const browser = await launchTestBrowser(), page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const pageErrors: string[] = []
  page.on('pageerror', error => { if (pageErrors.length < 5) pageErrors.push(error.message.slice(0, 1000)) })
  let server: ReturnType<typeof createServer> | undefined
  const close = async () => {
    releaseInventory();releaseSummary();releaseNativeSkills();releaseUpdate();releaseCodexSkill()
    const results = await Promise.allSettled([browser.close(), server ? new Promise<void>((resolve, reject) => { server!.close(error => error ? reject(error) : resolve()); server!.closeAllConnections() }) : Promise.resolve()])
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason)
    if (failures.length) throw new AggregateError(failures, 'Agent lifecycle fixture cleanup failed')
  }
  try {
  const modules = new Map<string, string>(await getBaseAgentModules())
  const registrations = ['chrys', 'codex', 'opencode', 'pi'].map(id => ({ id, name: id === 'chrys' ? 'iCode' : id === 'codex' ? 'Codex' : id === 'opencode' ? 'OpenCode' : 'Pi', uiBundleId: id === 'chrys' ? 'agent-adapter-icode' : `agent-adapter-${id}` }))
  for (let index = 0; index < extraProviders; index++) {
    const id = `test-agent-${index}`; registrations.push({ id, name: `Test Agent ${index}`, uiBundleId: `agent-adapter-${id}` })
    modules.set(id, `export const version='test';export const agentUiApi=1;export function createAgentUi(ctx){return{async loadInstances(){return[{id:'fixture',name:'Test Agent ${index}',kind:'fixture',state:'Ready',identity:'fixture',facts:[],categories:['agent','model','skill','mcp','hook','plugin'].map(category=>({category,label:category,description:'fixture',unavailableReason:'fixture'})),startup:{cwd:'/test',terminals:[],launchLabel:'Start fixture',hint:'Fixture is not launchable',disabledReason:'fixture',chooseDirectory(){throw Error('fixture')},selectTerminal(){throw Error('fixture')},launch(){throw Error('fixture')}},mountConfiguration(){throw Error('fixture')},mountMaintenance(){return()=>{}}}]},mountAdoption(){return()=>{}},dispose(){}}}`)
  }
  const compiled = await getAgentMainBundle()
  server = createServer(async (req, res) => {
    if (req.url === '/app.js') { res.setHeader('content-type', 'text/javascript'); res.end(compiled); return }
    const moduleId = /^\/fixture\/([^/?]+)\.js/.exec(req.url ?? '')?.[1]
    if (moduleId) { res.setHeader('content-type', 'text/javascript'); res.end(modules.get(moduleId)); return }
    if (req.url === '/api/bundles/contributions') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ bundles: registrations.map(row => ({ id: row.uiBundleId, version: 'test', module: `/fixture/${row.id}.js?revision=fixture-native` })) })); return }
    if (req.method !== 'POST') { res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(`<style>${uiCss}</style><div class="framework-root"><main></main></div><script type="module" src="/app.js"></script>`); return }
    let raw = ''; for await (const chunk of req) raw += chunk
    const envelope = JSON.parse(raw); brokerRequests.push(envelope)
    const command = envelope.action === 'adapter.call' ? envelope.command : envelope
    requests.push(command); res.setHeader('content-type', 'application/json')
    if (holdInventory && command.action === 'chrys.configuration.list') await inventoryGate
    const reply = (result: unknown) => res.end(JSON.stringify({ result }))
    const error = (status: number, message: string) => { res.writeHead(status); res.end(JSON.stringify({ error: message })) }
    if (command.action === 'configuration.operation.target') {
      const save = command.command, id = `${save?.kind}:${save?.key}`
      if (save?.action !== 'chrys.configuration.save' || !configDocuments.has(id)) return error(400, 'unknown fixture configuration save target')
      return reply({ scope: [`fixture:${id}`] })
    }
    if (command.action === 'check-update') {
      if (holdUpdate) await updateGate
      control.runtime.maintenance = { state: 'idle', checkedAt: new Date().toISOString(), availableVersion: control.releaseVersion }
      return reply({ status: control.runtime })
    }
    if (command.action === 'attachment.list') return reply({removed:control.removed,legacyRemoved:control.oldAttachment,attached:control.oldAttachment?[...new Set([entryA,...control.attached])]:control.attached})
    if (command.action === 'attachment.add') { if (control.attachFails) return error(503, 'test attachment result unknown'); control.removed = control.removed.filter(id => id !== command.id); if (!control.oldAttachment && !control.attached.includes(command.id)) control.attached.push(command.id); return reply({id:command.id,attached:true}) }
    if (command.action === 'adapter.list') return reply({ adapters: registrations, remoteTools })
    if (command.action === 'environment.refresh' && remoteTools) return reply({ state: 'ready', shell: 'bash' })
    if (command.action === 'work.default.get') return reply({
      contractVersion: 1, owner: null, effectiveOwner: null,
      instances: control.openCodeAvailable && !control.removed.includes('opencode')
        ? [{ owner: { adapterId: 'opencode', instanceId: 'opencode' }, capability: { status: 'supported' } }] : [],
    })
    if (command.action === 'working-directory.list') return reply({ directories, recentDirectories })
    if (command.action === 'working-directory.set') { if (control.rejectDirectory) return error(400, 'test project is unavailable'); const key = JSON.stringify([command.adapterId, command.instanceId]); directories[key] = command.cwd; recentDirectories[key] = [command.cwd, ...(recentDirectories[key] ?? []).filter(path => path !== command.cwd)].slice(0, 5); return reply({ saved: true, directories, recentDirectories }) }
    if (command.action === 'resource.library-status') return reply({ guard: 'resource-library-status-v1', state: 'ready' })
    if (command.action === 'resource.list') return reply({ resources: [], applications: [], revision: null })
    if (command.action === 'terminal.list') return reply({ context: { ...control.runtime.launch, cwd: '/test', terminals: control.runtime.launch?.terminals ?? [{ id: 'terminal', name: 'Terminal' }, { id: 'ghostty', name: 'Ghostty' }], selectedTerminal: control.terminal } })
    if (command.action === 'terminal.select') { control.terminal = command.terminal; return reply({}) }
    if (command.action === 'terminal.choose-directory') return reply({ cancelled: false, cwd: '/test/chosen-project' })
    if (command.action === 'terminal.launch') {
      if (control.unreadable || control.statusOffline && command.action === 'status') return error(503, 'test connection lost')
      if (command.adapterId === 'chrys' && !control.runtime.discovery?.installations.some(item => item.entry === command.instanceId)) return error(409, 'test instance changed')
      return reply(control.runtime.launch?.mode === 'instructions' ? { message: '已取得启动指引', instructions: `cd '${command.cwd}' && '${command.instanceId}'` } : { message: `已请求在本机终端打开 ${command.adapterId}` })
    }
    if(command.action==='adapter.probe'&&envelope.adapterId==='pi'&&piProbe.timeout)return reply({provider:{id:'pi',name:'Pi',detected:true,health:'critical',capabilities:[],lastError:'已找到 Pi，但版本检查超时（10 秒）；请重新探测。',probe:{status:'timeout',durationMs:10000,timeoutMs:10000}},entry:'/test/bin/pi',environment:{canRefresh:true,generation:0,source:'process'}})
    if (command.action === 'adapter.probe') return reply({ provider: { id: envelope.adapterId, name: envelope.adapterId, detected: true, health: envelope.adapterId === 'opencode' && !control.openCodeAvailable ? 'unavailable' : 'healthy', version: envelope.adapterId === 'opencode' ? control.openCodeVersion : '0.84.0', capabilities: [], lastError: envelope.adapterId === 'opencode' && !control.openCodeAvailable ? 'native command check failed' : undefined }, environment: {canRefresh:true,generation:0,source:'process'}, ...(envelope.adapterId === 'pi' ? { entry: '/test/bin/pi' } : {entry:'/test/bin/opencode'}) })
    if(command.action==='configuration.list'){
      if(holdOpenCodeSummary)await summaryGate
      if(control.failOpenCodeSummary)return error(500,'fixture OpenCode read failed')
      return reply({configuration:{binding:'fixture',root:'/test/.opencode',version:'2.0.9',files:[],hooks:[],resources:{model:[],skill:[],mcp:[],plugin:[]}}})
    }
    if (command.action === 'instance.list') return reply({ installations: control.codexInstallations })
    if (command.action === 'codex.discover') { if (control.codexDiscoveryFailed) return error(503, 'test Codex discovery failure'); return reply({ candidates: codexFixture ? [{ kind: 'cli', entry: '/test/bin/codex', target: '/test/bin/codex' }, { kind: 'app', entry: '/Applications/ChatGPT.app', target: '/Applications/ChatGPT.app' }] : [] }) }
    if (command.action === 'codex.inspect') return reply({ inspection: { kind: command.kind, entry: command.entry, target: command.kind === 'cli' ? control.codexInspectTarget : command.entry, version: command.kind === 'cli' ? control.codexInspectVersion : '1.0.0', configRoot: command.kind === 'cli' ? control.codexInspectRoot : undefined, checkedAt: '2026-10-06T00:00:00Z', status: command.kind === 'cli' ? 'ready' : 'external-app' } })
    if (command.action === 'instance.adopt') { const item = { id: command.kind === 'cli' ? 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' : 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', kind: command.kind, entry: command.entry, target: command.expectedTarget, version: command.expectedVersion, configRoot: command.kind === 'cli' ? '/test/.codex' : undefined, checkedAt: '2026-10-06T00:00:00Z', status: command.kind === 'cli' ? 'ready' : 'external-app' }; const index = control.codexInstallations.findIndex(row => row.id === item.id); if (index < 0) control.codexInstallations.push(item); else control.codexInstallations[index] = item; return reply({ installation: item }) }
    if (command.action === 'codex.config') return reply({ configuration: { readAt: '2026-10-06T00:00:00Z', configRoot: '/test/.codex', skills: [{ name: 'test-skill', path: '/test/.codex/skills/test-skill', enabled: true }], mcpServers: [{ name: 'test-server', tools: 2 }], model: 'test-model', sandbox: 'read-only' } })
    if (command.action === 'codex.config.category' && command.category === 'skill') return reply({ configuration: { skills: [{ name: 'test-skill', path: '/test/.codex/skills/test-skill', sourceKey: 'skill_test', enabled: true }] } })
    if (command.action === 'config.native.read') {
      const codexVersion = String((control.codexInstallations[0] as { version?: string } | undefined)?.version ?? control.codexInspectVersion)
      const readOnly = !['0.155.1', '0.160.1'].includes(codexVersion)
      if (command.key === 'user_config') return reply({ document: { path: '/test/.codex/config.toml', content: '', format: 'toml', revision: 'a'.repeat(64), ...(readOnly ? { readOnly: true, readOnlyReason: '版本未验证' } : {}) } })
      if (command.key === 'skill_test') {
        if (codexSkillControl.hold) await codexSkillGate
        return reply({ document: { path: '/test/.codex/skills/test-skill/SKILL.md', content: '# Test skill', format: 'markdown', revision: 'a'.repeat(64) } })
      }
      if (command.key === 'settings') return reply({ document: { path: '/test/.pi/agent/settings.json', content: JSON.stringify({ defaultProvider: 'deepseek', defaultModel: 'native-model' }), format: 'json', revision: 'd'.repeat(64), readOnly: true, readOnlyReason: '版本未验证' } })
      if (command.key === 'models') return reply({ document: { path: '/test/.pi/agent/models.json', content: '{}\n', format: 'json', revision: 'e'.repeat(64), readOnly: true, readOnlyReason: '版本未验证', newFile: true } })
      return error(400, 'unknown fixture native file')
    }
    if (command.action === 'pi.config') {if(piProbe.timeout)return error(500,'已找到 Pi，但版本检查超时（10 秒）；请重新探测。');return reply({ configuration: { configRoot: '/test/.pi/agent', readAt: '2026-10-06T00:00:00Z', settingsPath: '/test/.pi/agent/settings.json', settingsPresent: true, customModelsPath: '/test/.pi/agent/models.json', customModelsPresent: false, theme: 'dark', models: [{ provider: 'deepseek', id: 'native-model' }], extensionFiles: ['/test/.pi/agent/extensions/git-ai.ts'], configuredSkills: [], configuredExtensions: [], skillDirectories: ['/test/.pi/agent/skills'] } })}
    if (command.action === 'chrys.configuration.list' && control.failInventory) return error(500, 'test inventory failed')
    if(command.action==='chrys.configuration.list'&&command.category==='skill'&&command.readMode!=='file'&&holdNativeSkills){nativeSkillsArrived();await nativeSkillGate;return error(500,'native Skill probe unavailable')}
    if (command.action === 'chrys.configuration.list' && control.cacheSkillDetails && command.category === 'skill' && command.readMode === 'file') {
      if (command.fresh || !skillDetailCache) skillDetailCache=structuredClone(control.skills)
      return reply({inventory:{target:command.target,readAt:new Date().toISOString(),resources:skillDetailCache}})
    }
    if (command.action === 'chrys.configuration.list') return reply({ inventory: { target: command.target, readAt: '2026-10-06T00:00:00Z', resources: [...['Code', 'Explore', 'General', 'Plan', 'QA'].map(key => ({ kind: 'agent', key, name: key, builtin: true })), ...(control.emptyModels ? [] : [{ kind: 'model', key: 'test-model', name: 'Test model' }]), ...control.skills] } })
    if (command.action === 'chrys.configuration.mcp' && control.failMcp) return error(500, 'test MCP inventory failed')
    if (command.action === 'chrys.configuration.mcp') return reply({ agents: ['Code', 'Explore', 'General', 'Plan', 'QA'].map(key => { const row = configDocuments.get(`agent:${key}`)!; return { ...row, resource: { kind: 'agent', key, name: key, builtin: true }, format: 'json' } }) })
    if (command.action === 'chrys.configuration.read' || command.action === 'chrys.configuration.save') {
      if (command.action === 'chrys.configuration.read' && command.kind === 'model') await modelRead.gate
      const id = `${command.kind}:${command.key}`, row = configDocuments.get(id); if (!row) return error(404, 'test native configuration missing')
      if(command.kind==='skill'){const resource=control.skills.find(item=>item.key===command.key);if(!resource)return error(404,'test Skill missing');return reply({document:{...row,resource,path:resource.path,format:'markdown',readOnly:resource.scope!=='user',source:'native-file',skill:{installationPath:resource.path!.replace(/SKILL\.md$/,''),scope:resource.scope,roles:[],attachments:[],inventorySource:'fixture'}}})}
      if (command.action === 'chrys.configuration.save') { if (row.revision !== command.expectedRevision) return error(409, 'test revision changed'); configDocuments.set(id, { content: command.content, revision: 'c'.repeat(64) }) }
      return reply({ document: { ...configDocuments.get(id), resource: { kind: command.kind, key: command.key, name: command.kind === 'model' ? command.key === 'host-model' ? 'Host Model' : 'Test model' : command.key, builtin: command.kind === 'agent' }, format: 'json' }, saved: command.action === 'chrys.configuration.save' })
    }
    if (control.unreadable || control.statusOffline && command.action === 'status') return error(503, 'test connection lost')
    if (Object.hasOwn(command, 'expectedEntry') && typeof command.expectedEntry === 'string' && !control.runtime.discovery?.installations.some(item => item.entry === command.expectedEntry)) return error(409, 'test instance changed')
    if (command.action === 'catalog') { if (control.catalogFailed) return error(503, control.catalogError); return reply({ releases: [{ version: control.releaseVersion, publishedAt: '2026-09-16T00:00:00Z', artifacts: [{ id: `${control.releaseVersion}:macos-aarch64`, platform: 'macos-aarch64', fileName: 'chrys.tar.gz', size: 1, sha256: 'a'.repeat(64) }] }] }) }
    if (command.action === 'inspect') return reply({ installation: installation(command.entry) })
    if (command.action === 'locate' && control.locateFails) return error(503, 'test attachment result unknown')
    if (command.action === 'select' && !control.runtime.discovery?.selected) {
      const selected = control.runtime.discovery?.installations.find(item => item.entry === command.entry)
      if (!selected) return error(400, 'installation not found')
      control.runtime.installed = true
      control.runtime.versionKnown = Boolean(selected.version)
      control.runtime.version = selected.version
    }
    if (command.action === 'select' || command.action === 'locate') { control.runtime.discovery!.selected = command.entry; if (command.action === 'locate') { control.removed = control.removed.filter(id => id !== command.entry); if (!control.runtime.discovery!.installations.some(item => item.entry === command.entry)) control.runtime.discovery!.installations.push(installation(command.entry)) } }
    if (control.taskReadFails && ['operation-current','operation-lookup'].includes(String(command.action))) return error(503, 'test task reply lost')
    if (command.action === 'upgrade') {
      control.runtime.operation = { id: 'fixture-install', retryOf: command.retryOf as string | undefined, requestId: String(command.requestId), installationEntry: command.expectedEntry as string ?? '/test/new-icode', state: 'finished', result: 'failed', installationEffect: 'unchanged', cleanupComplete: true, toVersion: String(command.version), startedAt: '2026-10-06T00:00:00Z', error: 'fixture stops before installation' }
      if (control.installCompletes) {
        control.runtime.installed = true; control.runtime.versionKnown = true; control.runtime.version = String(command.version)
        control.runtime.discovery = {state:'single',selected:'/test/new-icode',installations:[{...installation('/test/new-icode'),version:String(command.version)}]}
        control.runtime.operation = { ...control.runtime.operation, state: 'finished', result: 'completed', previousMethod: 'none', actualVersion: String(command.version),
          installationEffect: 'target-verified', resultEntry: '/test/new-icode', error: undefined }
      }
      if (control.dropUpgradeReply) return error(503, 'test upgrade reply lost')
      return reply({ operation: control.runtime.operation })
    }
    if (command.action === 'operation') return reply({ operation: control.runtime.operation })
    if (command.action === 'operation-diagnostics') {
      const op = control.runtime.operation!
      if (op.id !== command.operationId) return error(409, 'wrong operation')
      return reply({ operationId: op.id, state: op.state, result: op.result, error: op.error, related: [], text: '' })
    }
    if (command.action === 'operation-lookup') return reply({ operation: control.runtime.operation?.requestId === command.requestId ? control.runtime.operation : undefined })
    if (command.action === 'operation-abandon') {
      const op = control.runtime.operation
      if (!op || op.id !== command.operationId) return error(409, 'unexpected task')
      op.abandonedAt = new Date().toISOString()
      return reply({ operation: op, active: false, observedAt: op.abandonedAt, actions: { abandon: false, retry: false, reconcile: op.state === 'installing' } })
    }
    if (command.action === 'operation-reconcile') {
      const op = control.runtime.operation!
      if (op.id !== command.operationId) return error(409, 'unexpected task')
      op.control = { id: String(command.requestId), kind: 'reconcile', state: 'running', startedAt: new Date().toISOString() }
      return reply({ operation: op, active: true, observedAt: new Date().toISOString(), actions: {} })
    }
    if (command.action === 'operation-current') {
      const op = control.runtime.operation, active = control.finishingUpgrade || Boolean(op && op.state !== 'finished' && op.step)
      return reply({ operation: op, active, observedAt: new Date().toISOString(), actions: { cancel: active, terminate: op?.step === 'wait', retry: (op?.result === 'failed' || op?.result === 'cancelled') && !op.abandonedAt && !['package-unavailable', 'newer-installed'].includes(op.issue?.code ?? ''), abandon: (op?.result === 'failed' || op?.state === 'installing') && !op.abandonedAt, reconcile: op?.state === 'installing' && !op.step, recover: Boolean(op?.recoveryTarget?.identity && op.recoveryTarget.dataOperationId) } })
    }
    if (command.action === 'operation-process-plan') return reply({ plan: { id: command.scope === 'user' ? 'all-confirmed' : 'installation-confirmed', operationId: control.runtime.operation!.id, installationEntry: entryA, scope: command.scope, expiresAt: new Date(Date.now()+60_000).toISOString(), processes:
      (control.completePlan ?? control.runtime.operation!.idleWait!.blockers).map(row => row.pid !== 102 && row.pid !== 104
        ? { ...row, canTerminate:true }
        : { ...row, canTerminate:false, protectedReason:'无法核对进程身份，请在原终端退出',
          manualExitReason: control.runtime.operation!.control?.results?.find(item => item.pid === row.pid && item.state === 'failed')?.error }) } })
    if (command.action === 'operation-terminate' || command.action === 'operation-cancel') {
      const op=control.runtime.operation!
      op.control={id:String(command.requestId),kind:command.action==='operation-cancel'?'cancel':'terminate',state:'completed',startedAt:new Date().toISOString()}
      if (command.action==='operation-terminate' && op.idleWait) {
        op.idleWait.blockers = op.idleWait.blockers.filter(row=>row.pid===102)
        if (op.idleWait.blockers.length) {
          op.control.state = 'failed'
          op.control.results = [{pid:102,state:'failed',error:'无法核对进程身份，请在原终端退出'}]
          return reply({operation:op,active:true,observedAt:new Date().toISOString(),actions:{terminate:true,cancel:true}})
        }
      }
      op.state=command.action==='operation-cancel'?'finished':'installing';op.result=op.state==='finished'?'cancelled':undefined;op.step=op.state==='installing'?'install':undefined;op.cleanupComplete=command.action==='operation-cancel';op.idleWait=undefined
      return reply({operation:op,active:op.step==='install',observedAt:new Date().toISOString(),actions:{cancel:false,terminate:false,retry:op.result==='cancelled',reconcile:false}})
    }
    if (command.action === 'uninstall') {
      if (control.holdUninstall && !control.uninstallHeld) { control.uninstallHeld = true; notifyUninstallHeld(); await new Promise<void>(resolve => { control.releaseUninstall = resolve }) }
      if (control.uninstallFails) return error(500, "EBUSY: resource busy or locked, unlink 'icode.exe'")
      control.runtime = initial()
      return reply({ removed: true, dataRemoved: false })
    }
    if (command.action === 'launch-instructions') return reply({ instructions: { ...control.runtime.launch, entry: control.runtime.discovery?.selected, config: '/test/config', command: `cd '${command.cwd}' && '${control.runtime.discovery?.selected}'` } })
    return reply({ status: control.runtime })
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
  await page.locator('[data-object-state]').getByText(runtime.installed ? '已安装' : runtime.discovery?.state === 'failed' ? '探测失败' : runtime.discovery?.installations.length && (!runtime.discovery.selected || runtime.discovery.missingSelected) ? runtime.discovery.missingSelected ? '原实例已失效' : '未接入 Teams' : '尚未安装', { exact: false }).waitFor({ state: !runtime.installed && runtime.discovery?.state !== 'failed' ? 'attached' : 'visible' })
  await page.waitForFunction(() => !(document.querySelector('[data-refresh]') as HTMLButtonElement).disabled)
  return { page, control, piProbe, modelRead, requests, brokerRequests, configDocuments, releaseInventory, releaseSummary, releaseNativeSkills, nativeSkillArrival, releaseUpdate, codexSkillControl, releaseCodexSkill, close }
  } catch (error) {
    const failures: unknown[] = [error]
    if (pageErrors.length) failures.push(new Error(`Agent lifecycle page errors: ${JSON.stringify(pageErrors)}`))
    try { failures.push(new Error(`Agent lifecycle state: ${JSON.stringify(await page.locator('[data-status], [data-object-state]').allTextContents())}; actions: ${JSON.stringify(requests.slice(-20).map(request => request.action))}`)) } catch (diagnosticError) { failures.push(diagnosticError) }
    try { await close() } catch (cleanupError) { failures.push(cleanupError) }
    throw new AggregateError(failures, 'Agent lifecycle fixture initialization failed')
  }
}
caseTest('Remote management refresh shares a single environment read and targeted lookup reuses the selected probe', {
  category: 'unit', reason: 'Real browser checks the number and scope of Linux refresh operations with a multi-adapter broker.',
  timeout: 60_000,
}, async () => {
  const f = await fixture(initial(), 0, false, false, false, false, false, true)
  try {
    const { page, brokerRequests } = f
    const reads = () => brokerRequests.filter(r => r.action === 'environment.refresh')
    const probes = () => brokerRequests.filter(r => (r.command as {action?: string})?.action === 'adapter.probe')
    assert.equal(reads().length, 0)
    await page.locator('[data-refresh]').first().click()
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-refresh]')?.disabled)
    assert.deepEqual(reads(), [{ action: 'environment.refresh' }])
    await page.getByRole('button', { name: '添加 Agent', exact: true }).click()
    await page.locator('[data-adapter-picker]').getByRole('button', { name: 'OpenCode', exact: true }).click()
    const lookup = page.locator('[data-add-panel] [data-attachment-lookup] button:visible:not(:disabled)')
    await lookup.waitFor()
    brokerRequests.length = 0
    await lookup.click()
    await lookup.waitFor()
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-refresh]')?.disabled)
    assert.deepEqual(reads(), [{ action: 'environment.refresh', adapterId: 'opencode' }])
    assert.deepEqual(probes().map(r => r.adapterId), ['opencode'])
    assert.ok(!brokerRequests.some(r => ['adapter.list', 'work.default.get', 'working-directory.list'].includes(String(r.action))))
    f.control.openCodeAvailable = true
    brokerRequests.length = 0
    await lookup.click()
    await lookup.waitFor()
    await page.waitForFunction(() => !document.querySelector<HTMLButtonElement>('[data-refresh]')?.disabled)
    await selectAgent(page, 'opencode')
    await assertLocatorVisible(page.locator('[data-work-default]'))
    assert.deepEqual(brokerRequests.filter(r => r.action === 'work.default.get'), [{ action: 'work.default.get', changedAdapterId: 'opencode' }])
    assert.deepEqual(probes().map(r => r.adapterId), ['opencode'])
    assert.deepEqual(reads(), [{ action: 'environment.refresh', adapterId: 'opencode' }])
  } finally { await f.close() }
})

let externalCloseProbed = false
async function selectAgent(page: Awaited<ReturnType<typeof fixture>>['page'], id: string) {
  if (await page.locator('[data-maintenance-dialog]').getAttribute('open') !== null) await page.getByRole('button', { name: '关闭实例管理', exact: true }).click()
  if (await page.locator('[data-add-panel]').getAttribute('open') !== null) await page.getByRole('button', { name: '关闭添加 Agent', exact: true }).click()
  await page.locator('[data-all]').click()
  await page.waitForFunction(() => document.querySelector('[data-all-panel]') !== null && !document.querySelector('[data-all-panel]')!.hasAttribute('hidden'))
  if (!externalCloseProbed) {
    externalCloseProbed = true
    await page.locator('[data-summary]').click()
    await page.waitForFunction(() => document.querySelector('[data-all-panel]')?.hasAttribute('hidden') === true)
    await page.locator('[data-all]').click()
    await page.waitForFunction(() => document.querySelector('[data-all-panel]') !== null && !document.querySelector('[data-all-panel]')!.hasAttribute('hidden'))
  }
  const name = id === 'chrys' ? 'iCode' : id === 'pi' ? 'Pi' : id === 'opencode' ? 'OpenCode' : id
  await page.getByLabel('搜索 Agent', { exact: true }).fill(name)
  const candidate = page.locator('[data-results] button').filter({ hasText: name })
  await (id === 'chrys' ? candidate.filter({ hasText: entryA }) : candidate).click()
  await page.waitForFunction(() => document.querySelector('[data-all]')?.getAttribute('aria-expanded') === 'false')
}

caseTest('Pi timeout retains the instance and explicit reprobe restores startup and configuration', {category:'unit',reason:'The real manager loads Pi UI through its plugin contract, retains a timed-out installed path, and replaces a clean failed configuration controller after a successful reprobe.',timeout:30000},async()=>{
  const f=await fixture(initial())
  try{
    f.piProbe.timeout=true
    await f.page.getByRole('button',{name:'检查状态',exact:true}).click();await selectAgent(f.page,'pi')
    await f.page.locator('[data-object-state]').getByText('版本检查超时',{exact:true}).waitFor()
    await assertLocatorInnerText(f.page.locator('[data-summary]'), /\/test\/bin\/pi/)
    assert.equal(await f.page.getByRole('button',{name:'启动 Pi',exact:true}).isEnabled(),false)
    await f.page.locator('[data-config-entry=model]').click()
    await f.page.locator('[data-summary-error]').getByText(/版本检查超时/).waitFor()
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    f.piProbe.timeout=false
    await f.page.getByRole('button',{name:'重新探测',exact:true}).click()
    await f.page.locator('[data-object-state]').getByText('可用',{exact:true}).waitFor()
    assert.equal(await f.page.getByRole('button',{name:'启动 Pi',exact:true}).isEnabled(),true)
    assert.equal(await f.page.getByRole('button',{name:'重新探测',exact:true}).isVisible(),false)
    await f.page.locator('[data-config-entry=model]').click()
    await f.page.getByLabel('默认模型',{exact:true}).waitFor()
    assert.equal(await f.page.getByLabel('默认模型',{exact:true}).inputValue(),'native-model')
    assert.equal(await f.page.locator('[data-summary-error]:visible').count(),0)
    assert.equal(await f.page.locator('[data-configuration-editor]').count(),1)
  }finally{await f.close()}
})

caseTest('OpenCode identity is usable during a slow summary and failed configuration reads can retry', {category:'unit',reason:'The real adapter is loaded by the management page while native configuration is held, then rejects a refresh and succeeds through the visible retry action.',timeout:30000},async()=>{
  const f=await fixture(initial(),0,false,false,true)
  try{
    await selectAgent(f.page,'opencode')
    await assertLocatorInnerText(f.page.locator('[data-object-name] [data-title]'), 'OpenCode 2.0.9')
    await assertLocatorInnerText(f.page.locator('[data-object-state]'), '可用')
    await assertLocatorInnerText(f.page.locator('[data-summary]'), /\/test\/bin\/opencode/)
    await f.page.locator('[data-config-entry=agent][aria-busy=false]').waitFor()
    assert.equal(await f.page.locator('[data-config-entry][aria-busy=true]').count(),5,'independent Agent discovery finishes while configuration categories remain held')
    assert.equal(await f.page.locator('[data-config-entry=agent]').isEnabled(),true)
    assert.equal(await f.page.getByRole('button',{name:'启动 OpenCode',exact:true}).isEnabled(),true)
    assert.equal((await f.page.locator('[data-config-entries]').innerText()).includes('0 项'),false)
    await f.page.screenshot({path:'coverage/agent-ui-opencode-loading.png'})
    await selectAgent(f.page,'pi');await selectAgent(f.page,'opencode')
    f.releaseSummary()
    await f.page.waitForFunction(()=>document.querySelectorAll('[data-config-entry][aria-busy=true]').length===0)
    await assertLocatorInnerText(f.page.locator('[data-config-entry=model]'), /0 项/)
    f.control.openCodeVersion='1.19.0';f.control.failOpenCodeSummary=true
    await f.page.getByRole('button',{name:'检查状态',exact:true}).click()
    await f.page.locator('[data-config-entry=model][data-load-error=true]').waitFor()
    await assertLocatorInnerText(f.page.locator('[data-config-entry=model]'), /fixture OpenCode read failed/)
    assert.equal(await f.page.locator('[data-config-entry=model]').isEnabled(),true)
    await assertLocatorInnerText(f.page.locator('[data-config-entry=model]'), /版本未验证/, 'query errors cannot replace the version warning')
    f.control.failOpenCodeSummary=false
    await f.page.locator('[data-config-entry=model]').click()
    await f.page.waitForFunction(()=>document.querySelector('[data-config-entry=model]')?.getAttribute('data-load-error')==='false'&&document.querySelector('[data-config-entry=model]')?.getAttribute('aria-busy')==='false')
    await assertLocatorInnerText(f.page.locator('[data-config-entry=model]'), /0 项/)
  }finally{await f.close()}
})

caseTest('iCode Skill card and details count grouped Skills and distinct sources consistently', {category:'unit',reason:'The production manager and iCode port consume scoped inventory fixtures, verifying shared/project aliases, source switching and refreshed card counts without installing or modifying personal Skills.',timeout:30000},async()=>{
  const f=await fixture(initial())
  try{
    const text='---\nname: review\ndescription: Review\n---\n'
    const setSkill=(key:string,scope:'shared'|'project',sourceId:string,body:string)=>{
      f.control.skills.push({kind:'skill',key,name:'review',scope,path:sourceId,skill:{key:'review',sourceId}})
      f.configDocuments.set('skill:'+key,{content:text+body,revision:key+'-1'})
    }
    setSkill('shared_review','shared','/global/review/SKILL.md','Global instructions')
    setSkill('project_review','project','/project/review/SKILL.md','Project instructions')
    setSkill('project_alias','project','/global/review/SKILL.md','Global instructions')
    await f.page.getByRole('button',{name:'检查状态',exact:true}).click()
    const card=f.page.locator('[data-config-entry=skill]')
    const cardText=await (await f.page.waitForFunction(()=>{
      const refreshButton=document.querySelector<HTMLButtonElement>('[data-refresh]')
      const entry=document.querySelector<HTMLElement>('[data-config-entry=skill]')
      if(refreshButton?.disabled || entry?.getAttribute('aria-busy')!=='false')return null
      return entry.textContent?.includes('Skill 1 项 · 来源 2 项')?entry.innerText:null
    })).jsonValue()
    assert.match(String(cardText),/来源 2 项/)
    await card.click()
    const dialog=f.page.locator('[data-config-dialog]'),selector=dialog.getByLabel('Skill 来源',{exact:true})
    await selector.waitFor();assert.equal(await selector.locator('option').count(),2)
    assert.equal(await selector.locator('option[value=project_alias]').count(),0,'the same physical global file has no duplicate project entry')
    assert.equal(await dialog.locator('[data-list] button').count(),1)
    await assertLocatorInnerText(dialog.locator('[data-status-message]'), /Skill 1 项 · 2 个来源/)
    await selector.selectOption('project_review')
    await f.page.waitForFunction(()=>document.querySelector<HTMLTextAreaElement>('[data-config-dialog] [data-content]')?.value.endsWith('Project instructions')===true)
    assert.equal(await dialog.locator('[data-actions]').isVisible(),false)
    assert.equal(await selector.isEnabled(),true)
    assert.equal(f.requests.some(row=>row.action==='chrys.configuration.save'),false)
  }finally{await f.close()}
})

caseTest('iCode MCP summary finishes with empty or populated declarations and distinguishes failed reads from zero', {
  category: 'unit', reason: 'The production iCode UI and common editor use controlled MCP responses to verify completed counts, empty details, explicit failures and retries without invoking an MCP server.', timeout: 30_000,
}, async () => {
  const f = await fixture(initial())
  try {
    const card = f.page.locator('[data-config-entry=mcp]')
    const settled = (count: number) => f.page.waitForFunction(value => {
      const card = document.querySelector('[data-config-entry=mcp]')
      return card?.getAttribute('aria-busy') === 'false' && card?.textContent?.includes(`配置 ${value} 项`)
    }, count)
    await settled(0)
    assert.doesNotMatch(await card.locator('small').innerText(), /正在读取/)
    await assertLocatorInnerText(card.locator('small'), '按所属 Agent 管理 Server')
    await card.click()
    await f.page.locator('[data-config-dialog] [data-empty]').getByText('当前范围暂无配置。', { exact: true }).waitFor()
    assert.doesNotMatch(await card.innerText(), /正在读取/)
    await f.page.getByRole('button', { name: '关闭配置', exact: true }).click()

    const agent = f.configDocuments.get('agent:Code')!
    agent.content = JSON.stringify({ name: 'Code', tools: { mcp: [{ name: 'search', transport: 'http', url: 'https://example.test/mcp' }] } })
    agent.revision = 'd'.repeat(64)
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await settled(1)
    assert.doesNotMatch(await card.locator('small').innerText(), /正在读取/)

    f.control.failMcp = true
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await f.page.locator('[data-config-entry=mcp][data-load-error=true][aria-busy=false]').waitFor()
    await assertLocatorInnerText(card, /test MCP inventory failed/)
    assert.doesNotMatch(await card.innerText(), /配置 0 项|正在读取/)
    assert.equal(await f.page.getByRole('button', { name: '启动 iCode', exact: true }).isEnabled(), true)

    f.control.failMcp = false
    await card.click()
    await settled(1)
    assert.equal(await card.getAttribute('data-load-error'), 'false')
    await assertLocatorInnerText(card.locator('small'), '按所属 Agent 管理 Server')
  } finally { await f.close() }
})

caseTest('Recommended iCode upgrade starts once from the header with no second dialog', {
  category: 'unit', reason: 'The actual header and adapter send a single frozen upgrade intent to the isolated broker.', timeout: 30_000,
}, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('button', { name: '升级至 1.1.0', exact: true }).click()
    await waitFor(() => f.requests.some(item => item.action === 'upgrade'), Boolean, 'header upgrade')
    const requests = f.requests.filter(item => item.action === 'upgrade')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].expectedEntry, entryA)
    assert.equal(requests[0].version, '1.1.0')
    assert.ok(requests[0].requestId)
    await assertLocatorHidden(f.page.locator('[data-maintenance-dialog]'))
    await f.page.locator('[data-maintenance-overview] [data-maintenance-summary]').waitFor()
  } finally { await f.close() }
})

caseTest('Recommended iCode upgrade refuses a changed instance before submitting', {
  category: 'unit', reason: 'The isolated broker mutates the target installation version after the header has rendered the recommendation.', timeout: 30_000,
}, async () => {
  const f = await fixture()
  try {
    const upgrade = f.page.getByRole('button', { name: '升级至 1.1.0', exact: true })
    await upgrade.waitFor()
    f.control.runtime.discovery!.installations[0].version = '1.0.5'
    await upgrade.click()
    await f.page.getByText(/安装状态已变化，请重新检查升级目标/).waitFor({ timeout: 5000 })
    assert.equal(f.requests.some(item => item.action === 'upgrade' || item.action === 'select'), false)
  } finally { await f.close() }
})

async function assertUpgradeDisplays(page: Awaited<ReturnType<typeof fixture>>['page'], title: RegExp, tone: string, detail = title) {
  const summary = page.locator('[data-maintenance-overview] [data-maintenance-summary]')
  const card = page.locator('[data-maintenance-body] [data-upgrade-task]')
  await assertLocatorText(summary.locator('strong'), title)
  await assertLocatorAttribute(summary, 'data-tone', tone)
  await assertLocatorText(card.locator('[data-task-title]'), detail)
  await assertLocatorAttribute(card, 'data-tone', tone)
  await assertLocatorText(page.locator('[data-maintenance-body] [data-operation]'), detail)
}

caseTest('Cancelling iCode from the header targets the displayed task and restores access without a refresh', {
  category: 'unit', reason: 'The isolated broker returns a terminal snapshot directly from the cancellation request.', timeout: 30_000,
}, async () => {
  const runtime = initial()
  runtime.operation = { id: 'cancel-this-upgrade', state: 'preparing', step: 'wait', toVersion: '1.1.0', fromVersion: '1.0.0', installationEntry: entryA, installationEffect: 'unchanged', startedAt: new Date().toISOString() }
  const f = await fixture(runtime)
  try {
    const strip = f.page.locator('[data-maintenance-overview] [data-maintenance-summary]')
    const cancel = strip.getByRole('button', { name: '取消升级', exact: true })
    await cancel.waitFor()
    await assertLocatorDisabled(f.page.locator('[data-start]'))
    await cancel.click()
    await waitFor(() => f.requests.some(item => item.action === 'operation-cancel'), Boolean, 'header cancel')
    assert.deepEqual(f.requests.filter(item => item.action === 'operation-cancel').map(item => item.operationId), ['cancel-this-upgrade'])
    await strip.getByText('升级已取消', { exact: true }).waitFor({ timeout: 6000 })
    await f.page.locator('[data-start]:enabled').waitFor({ timeout: 5000 })
    await f.page.locator('[data-config-entry=agent]:enabled[aria-busy=false]').waitFor({ timeout: 5000 })
    await assertLocatorHidden(f.page.locator('[data-maintenance-dialog]'))
    await strip.getByRole('button', { name: '查看升级' }).click()
    await assertUpgradeDisplays(f.page, /升级已取消/, 'info')
  } finally { await f.close() }
})

caseTest('A pending iCode check pauses all five summaries and a successful check restores them in place', {
  category: 'unit', reason: 'The isolated adapter receives a persisted task and a subsequent verified result while the page remains mounted.', timeout: 30_000,
}, async () => {
  const runtime = initial()
  runtime.operation = { id: 'review', state: 'installing', installationEntry: entryA, installationEffect: 'unverified', cleanupComplete: false, toVersion: '1.0.0', startedAt: new Date().toISOString(), issue: { code: 'data-changed', step: 'verify', message: '配置变化', guidance: '请核对', changedFiles: ['/test/config/settings.yaml'] } }
  const f = await fixture(runtime)
  try {
    const strip = f.page.locator('[data-maintenance-overview] [data-maintenance-summary]')
    await strip.waitFor()
    for (const kind of ['agent','model','hook','mcp','skill']) {
      const card = f.page.locator(`[data-config-entry=${kind}]`)
      await assertLocatorDisabled(card)
      await assertLocatorAttribute(card, 'data-load-error', 'false')
    }
    assert.equal(f.requests.some(item => String(item.action).startsWith('chrys.configuration.')), false)
    await strip.getByRole('button', { name: '查看升级' }).click()
    await assertUpgradeDisplays(f.page, /安装需要处理/, 'warning', /配置文件发生变化/)
    await f.page.getByText(/^查看变化/).click()
    await f.page.locator('[data-maintenance-dialog]').getByText(/settings.yaml/).first().waitFor()
    await f.page.getByRole('button', { name: '检查安装状态', exact: true }).click()
    await waitFor(() => f.requests.some(item => item.action === 'operation-reconcile'), Boolean, 'manual check')
    f.control.runtime.operation = { ...runtime.operation!, state: 'finished', result: 'completed', installationEffect: 'target-verified', cleanupComplete: true, issue: undefined, control: undefined, actualVersion: '1.0.0' }
    await f.page.keyboard.press('Escape')
    await f.page.locator('[data-config-entry=agent]:enabled[aria-busy=false]').waitFor()
    assert.ok(f.requests.some(item => item.action === 'chrys.configuration.mcp'))
    for (const kind of ['agent','model','hook','skill']) assert.ok(f.requests.some(item => item.action === 'chrys.configuration.list' && item.category === kind))
  } finally { await f.close() }
})

caseTest('iCode automatically shows an update without reloading configuration summaries', { category: 'unit', reason: 'The real manager and adapter keep held native reads intact while a background release check publishes the update button.', timeout: 30_000 }, async () => {
  const f = await fixture(initial(), 0, false, true, false, false, true)
  try {
    await waitFor(() => f.requests.filter(item => item.action === 'check-update').length, count => count === 1, 'automatic update request')
    await f.page.locator('[data-config-entry=model][aria-busy=true]').waitFor()
    const statusReads = f.requests.filter(item => item.action === 'status').length
    const configurationReads = f.requests.filter(item => item.action === 'chrys.configuration.list').length
    f.releaseUpdate()
    await f.page.getByRole('button', { name: '升级至 1.1.0', exact: true }).waitFor()
    assert.equal(f.requests.filter(item => item.action === 'status').length, statusReads)
    assert.equal(f.requests.filter(item => item.action === 'chrys.configuration.list').length, configurationReads)
    assert.equal(await f.page.getByRole('button', { name: '启动 iCode', exact: true }).isEnabled(), true)
    assert.equal(f.requests.some(item => ['upgrade','repair'].includes(String(item.action))), false)
  } finally { await f.close() }
})

caseTest('iCode is usable before a slow configuration inventory returns and narrow layouts stay within the page', { category: 'unit', reason: 'The real adapter and common page receive a deliberately held inventory response; installation identity and launch remain usable without fabricated counts.', timeout: 30_000 }, async () => {
  const f = await fixture(initial(), 0, false, true)
  try {
    assert.equal(await f.page.getByRole('button', { name: '启动 iCode', exact: true }).isEnabled(), true)
    await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).getByText('正在读取配置摘要…', { exact: true }).waitFor()
    await f.page.waitForFunction(() => !(document.querySelector('[data-refresh]') as HTMLButtonElement).disabled)
    const reads=f.requests.filter(item=>item.action==='chrys.configuration.list')
    assert.deepEqual(reads.map(item=>item.category).sort(),['agent','hook','model','skill'],'each independent category has one in-flight read')
    assert.equal(reads.find(item=>item.category==='skill')!.cwd,'/test/saved-project','the restored directory is bound to Skill discovery')
    assert.equal(reads.find(item=>item.category==='hook')!.cwd,'/test/saved-project','iCode >= 0.38.0 binds the restored directory to project Hook discovery')
    assert.equal(reads.filter(item=>item.category!=='skill'&&item.category!=='hook').every(item=>item.cwd===undefined),true,'user configuration categories do not enumerate project Skill or Hook sources')
    assert.equal(await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).innerText().then(text => text.includes('0 项')), false)
    await f.page.setViewportSize({ width: 420, height: 800 })
    assert.equal(await f.page.locator('[data-config-entries]').evaluate(element => getComputedStyle(element).gridTemplateColumns.split(' ').length), 1)
    assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    f.releaseInventory()
    await f.page.getByRole('button', { name: '管理 Agent 配置', exact: true }).getByText('配置 5 项 →', { exact: true }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).isEnabled(), true)
    f.control.catalogFailed = true; f.control.catalogError = 'server bundle chrys-release-catalog-server is not loaded'
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await f.page.waitForFunction(() => !(document.querySelector('[data-refresh]') as HTMLButtonElement).disabled)
    assert.equal(f.requests.some(item => item.action === 'catalog'), false, 'checking local state must not query the remote update catalog')
    assert.equal((await f.page.locator('[data-status]').innerText()).includes('摘要读取失败'), false)
    assert.equal(f.requests.filter(item => item.action === 'chrys.configuration.list').at(-1)!.fresh, true, 'an explicit status check reads the native inventory again')
    assert.equal(await f.page.getByRole('button', { name: '启动 iCode', exact: true }).isEnabled(), true)
    assert.equal(await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).isEnabled(), true)
  } finally { await f.close() }
})

caseTest('A uv inventory that cannot be read is shown on the instance card without disabling launch', { category: 'unit', reason: 'The real adapter UI renders the instance fact and status suffix for an unreadable uv inventory while the launch action stays enabled: the failure is a candidate fact, not a device-wide failure.', timeout: 30_000 }, async () => {
  const runtime = initial()
  runtime.discovery!.installations[0] = { ...installation(entryA), uvError: 'uv tool list failed (4): error: fake uv cannot list tools' }
  const f = await fixture(runtime)
  try {
    assert.equal(await f.page.getByRole('button', { name: '启动 iCode', exact: true }).isEnabled(), true)
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    const facts = await (await f.page.waitForFunction(() => {
      const el = document.querySelector('[data-maintenance-body] [data-overview-instance]')
      return el?.textContent?.includes('uv 工具清单') ? el.textContent : null
    })).jsonValue()
    assert.equal(String(facts ?? '').includes('uv 工具清单'), true, String(facts ?? 'missing instance facts'))
    assert.equal(String(facts ?? '').includes('读取失败：uv tool list failed (4)'), true)
    await f.page.locator('[data-maintenance-body] [data-settings-fold=advanced] > summary').click()
    await f.page.locator('[data-maintenance-body]').getByText('查看全部路径', { exact: true }).click()
    await f.page.locator('[data-maintenance-body] [data-instance]').getByText(/uv 清单：uv tool list failed \(4\)/).waitFor()
    assert.equal(f.requests.some(item => item.action === 'terminal.launch'), false)
  } finally { await f.close() }
})

caseTest('Agent object switch preserves drafts and targets launch without implicit operations', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    await f.page.getByLabel('工作目录', { exact: true }).fill('/test/draft')
    await selectAgent(f.page, 'pi')
    await assertLocatorInnerText(f.page.locator('[data-object-name] [data-title]'), 'Pi 0.84.0')
    await f.page.locator('[data-all]').click()
    const piChoice = f.page.locator('[data-results] button').filter({ hasText: 'Pi 0.84.0 · 可用' })
    await assertLocatorInnerText(piChoice.locator('small'), '/test/bin/pi', 'the managed Pi choice shows its probed file location')
    await piChoice.click()
    await assertLocatorInnerText(f.page.locator('[data-config-entry="model"]'), /版本未验证/)
    assert.equal(await f.page.locator('[data-config-entry="model"]').isEnabled(), true)
    await assertLocatorInnerText(f.page.locator('[data-config-entry="hook"]'), /版本未验证/, 'the installation warning also remains visible for read-only Hook')
    await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).click()
    await f.page.getByLabel('默认模型', { exact: true }).waitFor()
    assert.equal(await f.page.getByLabel('默认模型', { exact: true }).inputValue(), 'native-model')
    await assertLocatorInnerText(f.page.locator('[data-configuration-editor] [data-source]'), /\/test\/\.pi\/agent\/settings\.json/)
    assert.equal(await f.page.locator('[data-configuration-editor] [data-actions]').isVisible(), false, 'an unverified Pi version renders the native source read-only')
    await assertLocatorInnerText(f.page.locator('[data-configuration-editor] [data-editor-heading] [data-read-only]'), '版本未验证')
    await f.page.keyboard.press('Escape')
    await selectAgent(f.page, 'chrys')
    assert.equal(await f.page.getByLabel('工作目录', { exact: true }).inputValue(), '/test/draft')
    assert.equal(f.requests.some(item => item.action === 'terminal.launch'), false)
    await f.page.getByRole('button', { name: '启动 iCode', exact: true }).click()
    await f.page.getByText('已请求在本机终端打开 chrys', { exact: true }).waitFor()
    assert.deepEqual(f.requests.find(item => item.action === 'terminal.launch'), { action: 'terminal.launch', adapterId: 'chrys', instanceId: entryA, cwd: '/test/draft', terminal: 'terminal' })
    assert.equal(f.requests.some(item => ['upgrade','confirm-operation','locate','instance.adopt'].includes(String(item.action))), false)
  } finally { await f.close() }

})

caseTest('Remote iCode management shows device startup guidance and copies it without launching a process', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const runtime = initial(); runtime.launch = { mode: 'instructions', hostname: 'headless-device', user: 'native-user', cwd: '/test' }
  const f = await fixture(runtime)
  try {
    await f.page.context().grantPermissions(['clipboard-read','clipboard-write'])
    await f.page.getByLabel('工作目录', { exact: true }).fill('/test/remote-work')
    await f.page.getByRole('button', { name: '启动指引', exact: true }).click()
    await f.page.locator('[data-launch-guide]').waitFor()
    const guide = `cd '/test/remote-work' && '${entryA}'`
    await assertLocatorInnerText(f.page.locator('[data-launch-instructions]'), guide)
    await f.page.getByRole('button', { name: '复制启动命令', exact: true }).click()
    await f.page.getByText('已复制启动命令。', { exact: true }).waitFor()
    assert.equal(await f.page.evaluate(() => navigator.clipboard.readText()), guide)
    await f.page.getByLabel('工作目录', { exact: true }).fill('/test/changed-work')
    assert.equal(await f.page.locator('[data-launch-guide]').isVisible(), false)
    await assertLocatorText(f.page.locator('[data-launch-instructions]'), '')
    await f.page.getByRole('button', { name: '启动指引', exact: true }).click()
    await f.page.locator('[data-launch-guide]').waitFor()
    await selectAgent(f.page, 'pi')
    assert.equal(await f.page.locator('[data-launch-guide]').isVisible(), false)
    assert.equal(f.requests.some(item => item.action === 'launch'), false)
    assert.equal(f.requests.filter(item => item.action === 'terminal.launch').length, 2)
  } finally { await f.close() }

})

caseTest('OpenCode terminal action is enabled only after a healthy command check', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    await selectAgent(f.page, 'opencode')
    assert.equal(await f.page.getByRole('button', { name: '启动 OpenCode', exact: true }).isEnabled(), false)
    await assertLocatorInnerText(f.page.locator('[data-use-hint]'), /native command check failed/)
    assert.equal(f.requests.some(item => item.action === 'terminal.launch'), false)
    f.control.openCodeAvailable = true
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await f.page.waitForFunction(() => !(document.querySelector('[data-start]') as HTMLButtonElement)?.disabled)
    await f.page.getByRole('button', { name: '启动 OpenCode', exact: true }).click()
    await f.page.getByText('已请求在本机终端打开 opencode', { exact: true }).waitFor()
    assert.deepEqual(f.requests.find(item => item.action === 'terminal.launch'), { action:'terminal.launch',adapterId:'opencode',instanceId:'opencode',cwd:'/test',terminal:'terminal' })
  } finally { await f.close() }

})

caseTest('iCode discovery selection and inspected custom path adoption are separate from installation', { category: 'unit', reason: 'Real adapter UI and isolated broker verify explicit attachment, checked custom paths and frozen selection without installation or terminal side effects.', timeout: 60_000 }, async () => {
  const f = await fixture()
  try {
    f.control.removed = [entryB]
    await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button', { name: 'iCode', exact: true }).click()
    await f.page.getByRole('radio', {name:'iCode · '+entryB, exact:true}).check()
    await f.page.locator('[data-adoption-submit]').click()
    assert.equal(f.requests.some(item => ['select','locate','attachment.add'].includes(String(item.action))), false)
    await f.page.getByRole('button', {name:'确认接入',exact:true}).click()
    await f.page.getByText('已接入：'+entryB,{exact:true}).waitFor()
    assert.deepEqual(f.requests.filter(item=>item.action==='attachment.add'),[{action:'attachment.add',id:entryB}])
    assert.equal(f.requests.some(item=>item.action==='locate'),false)
    assert.equal(await f.page.getByRole('radio',{name:'iCode · '+entryB,exact:true}).isDisabled(),true)
    await f.page.getByText('通过程序路径接入',{exact:true}).click()
    await f.page.getByLabel('iCode 程序路径',{exact:true}).fill('/test/custom-chrys')
    await f.page.getByRole('tab',{name:'安装',exact:true}).click()
    await f.page.getByText('本机已有 iCode',{exact:true}).waitFor()
    await f.page.getByRole('tab',{name:'接入已有',exact:true}).click()
    assert.equal(await f.page.getByLabel('iCode 程序路径',{exact:true}).inputValue(),'/test/custom-chrys')
    assert.equal(await f.page.locator('[data-adoption-submit]').isEnabled(),false)
    await f.page.getByRole('button',{name:'检查路径',exact:true}).click()
    await f.page.getByText('检查通过 · iCode 1.0.0',{exact:true}).waitFor()
    assert.equal(f.requests.filter(item=>item.action==='locate').length,0)
    await f.page.locator('[data-adoption-submit]').click()
    await f.page.getByRole('button',{name:'确认接入',exact:true}).click()
    await f.page.getByText('已接入：/test/custom-chrys',{exact:true}).waitFor()
    assert.deepEqual(f.requests.filter(item=>item.action==='locate').at(-1),{action:'locate',entry:'/test/custom-chrys'})
    assert.equal(f.requests.some(item=>['upgrade','terminal.launch'].includes(String(item.action))),false)
    await f.page.getByRole('button',{name:'完成',exact:true}).click()
    assert.equal(await f.page.locator('[data-add-panel]').isVisible(),false)
  } finally {await f.close()}
})

caseTest('iCode add modes keep attached installations read-only and route updates to instance maintenance', {category:'unit',reason:'Real adapter UI proves mode switches never submit attachment or upgrade commands and existing installations cannot be upgraded through the add dialog.',timeout:30000},async()=>{
  const f=await fixture()
  try{
    f.control.attached=[entryA,entryB]
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'iCode',exact:true}).click()
    await f.page.getByRole('radio',{name:'iCode · '+entryA,exact:true}).waitFor()
    assert.equal(await f.page.getByRole('radio',{name:'iCode · '+entryA,exact:true}).isDisabled(),true)
    assert.equal(await f.page.locator('[data-adoption-submit]').isEnabled(),false)
    assert.equal(await f.page.getByRole('button',{name:'使用此 iCode',exact:true}).count(),0)
    await f.page.getByRole('tab',{name:'安装',exact:true}).click()
    await f.page.getByText('本机已有 iCode',{exact:true}).waitFor()
    assert.equal(await f.page.locator('[data-install-actions] button').count(),0)
    await f.page.getByRole('button',{name:'查看已有安装',exact:true}).click()
    assert.equal(await f.page.getByRole('tab',{name:'接入已有',exact:true}).getAttribute('aria-selected'),'true')
    assert.equal(f.requests.some(row=>['locate','attachment.add','upgrade','terminal.launch'].includes(String(row.action))),false)
    await f.page.getByRole('button',{name:'关闭添加 Agent',exact:true}).click()
    await f.page.getByRole('button',{name:'实例管理',exact:true}).click()
    await f.page.locator('[data-maintenance-dialog]').waitFor()
    assert.equal(await f.page.locator('[data-add-panel]').isVisible(),false)
    assert.equal(f.requests.some(row=>row.action==='upgrade'),false)
  }finally{await f.close()}
})

caseTest('iCode install-only flow explicitly confirms installation and attaches only the completed target version',{category:'unit',reason:'Real installation UI with a controlled operation receipt verifies version selection, expected target, completion readback and explicit reattachment without running an installer.',timeout:30000},async()=>{
  const runtime=initial()
  runtime.installed=false;runtime.versionKnown=false;runtime.version=undefined;runtime.discovery={state:'none',installations:[]}
  const f=await fixture(runtime)
  try{
    f.control.installCompletes=true;f.control.removed=['/test/new-icode']
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'iCode',exact:true}).click()
    await f.page.getByRole('button',{name:'前往安装',exact:true}).click()
    const submit=f.page.locator('[data-install-actions]').getByRole('button',{name:'安装并接入',exact:true})
    await submit.click()
    assert.equal(f.requests.some(row=>row.action==='upgrade'),false)
    await f.page.getByRole('dialog').filter({hasText:'安装并接入 iCode'}).getByRole('button',{name:'安装并接入',exact:true}).click()
    await f.page.getByText('已安装并接入：/test/new-icode',{exact:true}).waitFor()
    const upgradeRequest = f.requests.find(row=>row.action==='upgrade')!
    assert.match(String(upgradeRequest.requestId), /^[a-f0-9-]{36}$/)
    assert.deepEqual(upgradeRequest,{action:'upgrade',version:'1.1.0',expectedEntry:null,requestId:upgradeRequest.requestId})
    assert.deepEqual(f.requests.filter(row=>row.action==='attachment.add'),[{action:'attachment.add',id:'/test/new-icode'}])
    assert.equal(f.control.removed.includes('/test/new-icode'),false)
    assert.equal(f.requests.some(row=>row.action==='terminal.launch'),false)
    await f.page.getByRole('button',{name:'完成',exact:true}).click()
    assert.equal(await f.page.locator('[data-add-panel]').isVisible(),false)
  }finally{await f.close()}
})

function interruptedInstallation(): ChrysRuntimeStatus {
  return {
    ...initial(), installed: false, versionKnown: false, version: undefined, discovery: { state: 'none', installations: [] },
    operation: { id: '70b903ce-a81d-4552-bdde-ea19742af357', state: 'finished', result: 'failed', failedStep: 'download', previousMethod: 'none',
      error: 'fetch failed', issue: { code: 'execution-failed', step: 'download', message: '当前步骤未完成', guidance: '展开诊断查看具体失败原因' },
      installationEntry: '/test/new-icode', toVersion: '1.1.0', installationEffect: 'unchanged', cleanupComplete: true, startedAt: '2026-10-06T00:00:00Z' },
  }
}

async function openInstallPage(f: Awaited<ReturnType<typeof fixture>>) {
  await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click()
  await f.page.locator('[data-adapter-picker]').getByRole('button', { name: 'iCode', exact: true }).click()
  await f.page.getByRole('button', { name: '前往安装', exact: true }).click()
  const submit = f.page.locator('[data-install-actions]').getByRole('button', { name: '安装并接入', exact: true })
  await submit.waitFor()
  return submit
}

for (const path of ['direct', 'card', 'lost-reply', 'lost-retry'] as const) {
  caseTest('iCode install and attach completes once via ' + path, {
    category: 'unit', reason: 'Drive the real add dialog against a controlled installation and verify request ownership and attachment after a lost reply or retry.', timeout: 30_000,
  }, async () => {
    const runtime = interruptedInstallation()
    if (path === 'lost-reply') delete runtime.operation
    const retryOf = path === 'card' || path === 'lost-retry' ? runtime.operation?.id : undefined
    const f = await fixture(runtime)
    try {
      f.control.installCompletes = true
      f.control.removed = ['/test/new-icode']
      f.control.releaseVersion = path === 'direct' ? '1.2.0' : '1.1.0'
      f.control.dropUpgradeReply = path === 'lost-reply' || path === 'lost-retry'
      const submit = await openInstallPage(f)
      if (path === 'card' || path === 'lost-retry') {
        const card = f.page.locator('[data-install-guide] [data-upgrade-task]')
        await card.getByText('安装包下载失败', { exact: true }).waitFor()
        await assertLocatorCount(card.getByText('当前步骤未完成', { exact: true }), 0)
        await assertLocatorCount(card.locator('ol li'), 4)
        await assertLocatorCount(card.getByText('fetch failed', { exact: true }), 0)
        await card.getByRole('button', { name: '查看技术详情', exact: true }).click()
        await card.getByText('fetch failed', { exact: true }).waitFor()
        await card.getByRole('button', { name: '查看诊断', exact: true }).click()
        const diagnostics = f.page.getByRole('dialog', { name: '升级诊断' })
        await diagnostics.getByText('技术日志', { exact: true }).click()
        await assertLocatorInnerText(diagnostics.locator('pre'), /fetch failed/)
        await diagnostics.getByRole('button', { name: '关闭', exact: true }).click()
        if (path === 'lost-retry') f.control.taskReadFails = true
        await f.page.locator('[data-install-guide]').getByRole('button', { name: '重试安装并接入', exact: true }).click()
      } else {
        await submit.click()
        await f.page.getByRole('dialog').filter({ hasText: '安装并接入 iCode' }).getByRole('button', { name: '安装并接入', exact: true }).click()
      }
      if (path === 'lost-retry') {
        await f.page.locator('[data-install-guide] [data-task-error]').getByText(/任务状态未取得/).waitFor()
        assert.equal(f.requests.some(row => row.action === 'attachment.add'), false)
        f.control.taskReadFails = false
      }
      await f.page.getByText('已安装并接入：/test/new-icode', { exact: true }).waitFor()
      await assertLocatorHidden(f.page.locator('[data-adoption-cancel]'))
      await f.page.getByRole('button', { name: '完成', exact: true }).click()
      const expectedVersion = path === 'direct' ? '1.2.0' : '1.1.0'
      await f.page.locator('[data-maintenance-overview]').getByText(`已安装 iCode ${expectedVersion}`, { exact: true }).waitFor()
      const starts = f.requests.filter(row => row.action === 'upgrade')
      assert.deepEqual(starts.map(row => [row.expectedEntry, row.version, row.retryOf]), [[null, expectedVersion, retryOf]])
      if (f.control.dropUpgradeReply) assert.ok(f.requests.some(row => row.action === 'operation-lookup' && row.requestId === starts[0].requestId))
      assert.deepEqual(f.requests.filter(row => row.action === 'attachment.add'), [{ action: 'attachment.add', id: '/test/new-icode' }])
      assert.equal(f.control.removed.length, 0)
      assert.equal(f.requests.some(row => row.action === 'terminal.launch'), false)
    } finally { await f.close() }
  })
}

caseTest('iCode retry rechecks the local installation before sending the original version', {
  category: 'unit', reason: 'A newly detected installation must remain untouched until the user explicitly chooses to attach it.', timeout: 30_000,
}, async () => {
  const f = await fixture(interruptedInstallation())
  try {
    f.control.removed = [entryB]
    await openInstallPage(f)
    const retry = f.page.locator('[data-install-guide]').getByRole('button', { name: '重试安装并接入', exact: true })
    await retry.waitFor()
    f.control.runtime = initial()
    await retry.click()
    await f.page.getByText('可直接接入 Teams，无需重新安装。', { exact: true }).waitFor()
    await f.page.getByRole('button', { name: '接入已有安装', exact: true }).click()
    await f.page.getByRole('radio', { name: 'iCode · ' + entryB, exact: true }).check()
    assert.equal(f.requests.some(row => ['upgrade', 'attachment.add', 'locate'].includes(String(row.action))), false)
    await f.page.locator('[data-adoption-submit]').click()
    await f.page.getByRole('button', { name: '确认接入', exact: true }).click()
    await f.page.getByText('已接入：' + entryB, { exact: true }).waitFor()
    assert.deepEqual(f.requests.filter(row => row.action === 'attachment.add'), [{ action: 'attachment.add', id: entryB }])
  } finally { await f.close() }
})

caseTest('iCode card retry never queues an installation when the local status check fails', {
  category: 'unit', reason: 'A failed discovery is not an unacknowledged installation. Verify the add dialog can recheck and then retry normally.', timeout: 30_000,
}, async () => {
  const f = await fixture(interruptedInstallation())
  try {
    await openInstallPage(f)
    const retry = f.page.locator('[data-install-guide]').getByRole('button', { name: '重试安装并接入', exact: true })
    await retry.waitFor()
    f.control.statusOffline = true
    await retry.click()
    await f.page.getByText(/^暂时无法检查本机安装，请重新检查。/).waitFor()
    assert.equal(f.requests.some(row => ['upgrade', 'attachment.add', 'operation-lookup'].includes(String(row.action))), false)
    assert.equal(await f.page.evaluate(() => sessionStorage.getItem('icode.pending-upgrade-request')), null)
    f.control.statusOffline = false
    f.control.installCompletes = true
    await f.page.getByRole('button', { name: '重新检查', exact: true }).click()
    await retry.click()
    await f.page.getByText('已安装并接入：/test/new-icode', { exact: true }).waitFor()
    assert.equal(f.requests.filter(row => row.action === 'upgrade').length, 1)
  } finally { await f.close() }
})

caseTest('iCode attachment readback failure rechecks without installing or attaching again', {
  category: 'unit', reason: 'The adapter reports a successful command but still lists the installation as detached. Recover through a read, never a second write.', timeout: 30_000,
}, async () => {
  const f = await fixture(interruptedInstallation())
  try {
    f.control.installCompletes = true
    f.control.oldAttachment = true
    await openInstallPage(f)
    await f.page.locator('[data-install-guide]').getByRole('button', { name: '重试安装并接入', exact: true }).click()
    await f.page.getByText(/^iCode 已安装，暂时无法确认接入结果。请重新检查。/).waitFor()
    f.control.oldAttachment = false
    await f.page.getByRole('button', { name: '重新检查', exact: true }).click()
    await f.page.locator('[data-existing-choice]').getByText('已接入', { exact: true }).waitFor()
    assert.equal(f.requests.filter(row => row.action === 'upgrade').length, 1)
    assert.equal(f.requests.filter(row => row.action === 'attachment.add').length, 1)
  } finally { await f.close() }
})

caseTest('iCode install lookup cannot attach a different installation of the same version', {
  category: 'unit', reason: 'Hold the operation lookup until discovery selects another entry. The recovered request must never attach that entry.', timeout: 30_000,
}, async () => {
  const f = await fixture(interruptedInstallation())
  try {
    await openInstallPage(f)
    f.control.installCompletes = true
    f.control.dropUpgradeReply = true
    f.control.taskReadFails = true
    await f.page.locator('[data-install-guide]').getByRole('button', { name: '重试安装并接入', exact: true }).click()
    const guide = f.page.locator('[data-install-guide]')
    await guide.locator('[data-task-error]').getByText(/任务状态未取得/).waitFor()
    f.control.runtime.discovery = { state: 'single', selected: entryB, installations: [{ ...installation(entryB), version: '1.1.0' }] }
    f.control.taskReadFails = false
    await f.page.getByText('无法确认哪一份 iCode 是本次安装的，请核对版本和位置后再接入。', { exact: true }).waitFor()
    assert.equal(f.requests.filter(row => row.action === 'upgrade').length, 1)
    assert.equal(f.requests.some(row => ['attachment.add', 'locate'].includes(String(row.action))), false)
  } finally { await f.close() }
})

caseTest('Opening an old iCode installation receipt never reattaches a removed instance',{category:'unit',reason:'Polling an earlier operation is read-only and must not acquire the install-and-attach intent of a new submission.',timeout:30000},async()=>{
  const runtime=initial()
  runtime.installed=false;runtime.versionKnown=false;runtime.version=undefined;runtime.discovery={state:'none',installations:[]}
  runtime.operation={id:'earlier-install',state: 'installing', step: 'install',toVersion:'1.1.0',startedAt:'2026-10-06T00:00:00Z'}
  const f=await fixture(runtime)
  try{
    f.control.removed=['/test/new-icode']
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'iCode',exact:true}).click()
    await f.page.getByRole('tab',{name:'安装',exact:true}).click()
    await f.page.locator('[data-install-operation-details]>summary').getByText('安装详情',{exact:true}).waitFor()
    f.control.runtime.installed=true;f.control.runtime.version='1.1.0';f.control.runtime.versionKnown=true
    f.control.runtime.discovery={state:'single',selected:'/test/new-icode',installations:[{...installation('/test/new-icode'),version:'1.1.0'}]}
    Object.assign(f.control.runtime.operation!, { state: 'finished', step: undefined, result: 'completed' })
    await f.page.getByText('本机已有 iCode',{exact:true}).waitFor()
    assert.equal(f.requests.some(row=>['upgrade','attachment.add','locate'].includes(String(row.action))),false)
    assert.equal(f.control.removed.includes('/test/new-icode'),true)
  }finally{await f.close()}
})

caseTest('iCode install-only refuses an installation that appears after the confirmation opens',{category:'unit',reason:'A concurrent installation must never turn an explicit first-install intent into an upgrade.',timeout:30000},async()=>{
  const runtime=initial()
  runtime.installed=false;runtime.versionKnown=false;runtime.version=undefined;runtime.discovery={state:'none',installations:[]}
  const f=await fixture(runtime)
  try{
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'iCode',exact:true}).click()
    await f.page.getByRole('button',{name:'前往安装',exact:true}).click()
    await f.page.locator('[data-install-actions]').getByRole('button',{name:'安装并接入',exact:true}).click()
    f.control.runtime={...initial(),discovery:{state:'single',selected:entryA,installations:[installation(entryA)]}}
    await f.page.getByRole('dialog').filter({hasText:'安装并接入 iCode'}).getByRole('button',{name:'安装并接入',exact:true}).click()
    await f.page.getByText('升级请在实例管理中操作',{exact:true}).waitFor()
    assert.equal(f.requests.some(row=>['upgrade','attachment.add','locate'].includes(String(row.action))),false)
    await assertLocatorHidden(f.page.locator('[data-install-actions]'))
  }finally{await f.close()}
})

caseTest('iCode add recovers explicitly from unreadable and unknown results without replaying attachment',{category:'unit',reason:'Read failures, unknown mutation outcomes and lost installations retain distinct states; retry rechecks rather than repeats a mutation.',timeout:30000},async()=>{
  const f=await fixture()
  try{
    f.control.removed=[entryB];f.control.unreadable=true
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'iCode',exact:true}).click()
    await f.page.getByText(/^本机状态读取失败：test connection lost（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    assert.equal(await f.page.getByRole('radio').count(),0)
    f.control.unreadable=false
    await f.page.getByRole('button',{name:'重新检查',exact:true}).click()
    await f.page.getByRole('radio',{name:'iCode · '+entryB,exact:true}).check()
    f.control.attachFails=true
    await f.page.locator('[data-adoption-submit]').click()
    await f.page.getByRole('button',{name:'确认接入',exact:true}).click()
    await f.page.getByText(/接入结果需要核对：test attachment result unknown/).waitFor()
    await f.page.getByRole('button',{name:'重新检查',exact:true}).click()
    await f.page.getByRole('radio',{name:'iCode · '+entryB,exact:true}).waitFor()
    assert.equal(f.requests.filter(row=>row.action==='attachment.add').length,1)
    f.control.runtime.installed=false;f.control.runtime.version=undefined;f.control.runtime.versionKnown=false
    f.control.runtime.discovery={state:'none',selected:entryA,missingSelected:true,installations:[]}
    await f.page.getByRole('button',{name:'关闭添加 Agent',exact:true}).click()
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'iCode',exact:true}).click()
    await f.page.getByText('原安装已不在本机：'+entryA,{exact:true}).waitFor()
    await f.page.getByRole('tab',{name:'安装',exact:true}).click()
    await f.page.locator('[data-install-actions]').getByRole('button',{name:'重新安装并接入',exact:true}).waitFor()
    assert.equal(f.requests.some(row=>row.action==='upgrade'),false)
  }finally{await f.close()}
})

caseTest('Pending iCode result retains operation ownership across object switches without manual outcome forms', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const runtime = initial(); runtime.operation = { id:'test-operation',installationEntry:entryA,toVersion:'1.1.0',state: 'installing',failedStep:'install',startedAt:'2026-09-16T00:00:00Z' }
  const f = await fixture(runtime)
  try {
    await f.page.getByRole('button', { name:'实例管理',exact:true }).click()
    const openRecords = async () => {
      const records = f.page.locator('[data-maintenance-body] [data-maintenance-record-details]')
      if (!(await records.evaluate(el => (el as HTMLDetailsElement).open))) await records.locator('> summary').click()
    }
    await f.page.locator('[data-maintenance-body] [data-task-title]').getByText('上次升级意外中断', {exact:false}).waitFor()
    await openRecords()
    await assertLocatorInnerText(f.page.locator('[data-maintenance-body] [data-operation]'), /chrys-a/)
    assert.equal(await f.page.locator('[data-maintenance-body] [data-form] button[type=submit]').isEnabled(), false)
    await assertLocatorAttribute(f.page.locator('[data-maintenance-body] [data-upgrade-task]'), 'data-operation-id', 'test-operation')
    assert.equal(await f.page.locator('[data-confirm-form]').count(), 0)
    await selectAgent(f.page,'pi'); await selectAgent(f.page,'chrys')
    await f.page.getByRole('button', {name:'实例管理',exact:true}).click()
    assert.equal(await f.page.locator('[data-confirm-form]').count(), 0)
    await f.page.locator('[data-maintenance-body] [data-task-title]').getByText('上次升级意外中断', {exact:false}).waitFor()
    await openRecords()
    await assertLocatorInnerText(f.page.locator('[data-maintenance-body] [data-operation]'), /chrys-a/)
    assert.equal(await f.page.locator('[data-maintenance-body] [data-form] button[type=submit]').isEnabled(), false)
    await assertLocatorAttribute(f.page.locator('[data-maintenance-body] [data-upgrade-task]'), 'data-operation-id', 'test-operation')
    assert.equal(f.requests.some(item => ['upgrade','confirm-operation','terminal.launch','select','locate'].includes(String(item.action))), false)
    await f.page.getByRole('button', {name:'关闭实例管理',exact:true}).click()
    f.control.attached=[entryA,entryB]
    await f.page.getByRole('button', {name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button', {name:'iCode',exact:true}).click()
    await f.page.getByRole('tab', {name:'接入已有',exact:true}).click()
    await assertLocatorDisabled(f.page.locator('[data-adoption-submit]'))
  } finally { await f.close() }
})

caseTest('Pending iCode review permits attaching a different installation but an active install still excludes changes', {
  category: 'unit', reason: 'Drive the same available second installation while the first one is idle or actively being replaced.', timeout: 45_000,
}, async () => {
  for (const phase of ['pending-confirmation', 'installing'] as const) {
    const runtime = initial()
    runtime.operation = { id: 'review-a', installationEntry: entryA, state: 'installing', step: phase === 'installing' ? 'install' : undefined, installationEffect: 'unverified', cleanupComplete: false, toVersion: '1.1.0', startedAt: '2026-09-16T00:00:00Z' }
    const f = await fixture(runtime)
    try {
      f.control.removed = [entryB]
      await f.page.getByRole('button', { name: '添加 Agent', exact: true }).click()
      await f.page.locator('[data-adapter-picker]').getByRole('button', { name: 'iCode', exact: true }).click()
      await f.page.locator('[data-existing-choice]').getByText('可接入', { exact: true }).waitFor()
      const submit = f.page.locator('[data-adoption-submit]')
      if (phase === 'installing') {
        await assertLocatorDisabled(submit)
        await assertLocatorCount(f.page.getByRole('button', { name: '确认接入', exact: true }), 0)
      } else {
        await submit.click()
        await f.page.getByRole('button', { name: '确认接入', exact: true }).click()
        await f.page.getByText('已接入：' + entryB, { exact: true }).waitFor()
        assert.deepEqual(f.requests.filter(item => item.action === 'attachment.add'), [{ action: 'attachment.add', id: entryB }])
      }
      assert.equal(f.requests.some(item => ['operation-abandon', 'operation-reconcile', 'upgrade'].includes(String(item.action))), false)
    } finally { await f.close() }
  }
})

caseTest('Abandoned iCode review keeps the current installation check and progress in the original task', {
  category: 'unit', reason: 'A failed startup after abandoning still offers the current check rather than a new download.', timeout: 30_000,
}, async () => {
  const runtime = initial()
  runtime.operation = { id: 'review-a', installationEntry: entryA, state: 'installing', installationEffect: 'unverified', cleanupComplete: false, toVersion: '1.1.0', startedAt: '2026-09-16T00:00:00Z' }
  const f = await fixture(runtime)
  try {
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    const card = f.page.locator('[data-maintenance-dialog] [data-upgrade-task]:visible')
    await card.getByRole('button', { name: '放弃任务', exact: true }).click()
    await f.page.getByRole('dialog').filter({ hasText: '放弃这次升级？' }).last().getByRole('button', { name: '放弃任务', exact: true }).click()
    await assertLocatorVisible(card.getByRole('button', { name: '检查当前安装', exact: true }))
    await assertLocatorCount(card.getByRole('button', { name: '放弃任务' }), 0)
    assert.equal(f.requests.find(item => item.action === 'operation-abandon')?.operationId, 'review-a')
    assert.equal(f.requests.some(item => item.action === 'upgrade'), false)
  } finally { await f.close() }
})

caseTest('Unreadable iCode state disables submission until original state is verified; catalog errors stay explicit', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    f.control.unreadable = true
    await f.page.getByRole('button', {name:'启动 iCode',exact:true}).click()
    await f.page.getByText(/^操作未完成：test connection lost（诊断 ID：[0-9a-f]{32}）$/, {exact:true}).waitFor()
    assert.equal(await f.page.getByRole('button', {name:'启动 iCode',exact:true}).isEnabled(), false)
    await f.page.getByRole('button', {name:'检查状态',exact:true}).click()
    await f.page.locator('[data-status]').getByText('iCode 读取失败：test connection lost', {exact:false}).waitFor()
    assert.equal(await f.page.getByRole('button', {name:'启动 iCode',exact:true}).isEnabled(), false)
    assert.equal(f.requests.filter(item => item.action === 'terminal.launch').length, 1)
    f.control.unreadable = false; f.control.catalogFailed = true
    await f.page.getByRole('button', {name:'检查状态',exact:true}).click()
    await f.page.waitForFunction(() => !(document.querySelector('[data-start]') as HTMLButtonElement).disabled)
    await f.page.getByRole('button', {name:'实例管理',exact:true}).click()
    await f.page.getByRole('button', {name:'检查更新',exact:true}).click()
    await f.page.getByText(/^检查 iCode 更新失败：test catalog failure（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    assert.equal(await f.page.locator('[data-maintenance-body] [data-catalog-error]').isVisible(), true)
    assert.equal((await f.page.locator('[data-maintenance-body] [data-form] select[name=version]').inputValue()) ?? '', '', 'catalog failure leaves a disabled placeholder option instead of an empty select')
    assert.equal(await f.page.locator('[data-maintenance-body] [data-form] button[type=submit]').isEnabled(), false)
    await f.page.locator('[data-maintenance-body] [data-settings-fold=advanced] > summary').click()
    await f.page.locator('[data-maintenance-body]').getByText('查看全部路径', {exact:true}).click()
    assert.equal(await f.page.locator('[data-maintenance-body] [data-paths]').isVisible(), true)
  } finally { await f.close() }

})

caseTest('First installation, discovery failure and external installation expose only applicable maintenance', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  for (const state of ['empty','failed','external','current']) {
    const runtime = initial()
    if (state === 'empty') { runtime.installed=false; runtime.versionKnown=false; runtime.version=undefined; runtime.discovery={state:'none',installations:[]} }
    if (state === 'failed') { runtime.installed=false; runtime.discovery!.state='failed';runtime.discovery!.error='test permission denied' }
    if (state === 'external') runtime.discovery!.installations[0].method='external'
    if (state === 'current') { runtime.version='1.1.0';runtime.discovery!.installations[0].version='1.1.0' }
    const f = await fixture(runtime)
    try {
      if (state === 'empty') {
        assert.equal(await f.page.locator('[data-startup]').isVisible(), false)
        assert.equal(await f.page.locator('[data-setup-hint]').isVisible(), true)
        assert.equal(await f.page.locator('[data-config-summary]').getAttribute('open'), null)
        assert.equal(await f.page.locator('[data-config-entries]').isVisible(), false)
        await f.page.locator('[data-config-summary] summary').click()
        assert.equal(await f.page.locator('[data-config-entries]').isVisible(), true)
        assert.equal(await f.page.getByRole('button', {name:'管理 Agent 配置',exact:true}).isEnabled(), false)
        await f.page.getByRole('button', {name:'添加 Agent',exact:true}).click()
        await f.page.locator('[data-adapter-picker]').getByRole('button', {name:'iCode',exact:true}).click()
        await f.page.getByRole('tab', {name:'安装',exact:true}).click()
        await f.page.locator('[data-install-actions]').getByRole('button', {name:'安装并接入',exact:true}).click()
        await f.page.getByRole('dialog').filter({hasText:'安装并接入 iCode'}).getByRole('button', {name:'安装并接入',exact:true}).click()
        await f.page.locator('[data-upgrade-task]').getByText('上次安装未完成', {exact:true}).waitFor()
        const upgrades = f.requests.filter(item => item.action === 'upgrade')
        assert.equal(upgrades.length, 1)
        assert.equal(upgrades[0].version, '1.1.0')
        assert.equal(upgrades[0].expectedEntry, null)
        assert.equal(f.requests.some(item => item.action === 'operation-current'), true)
        assert.equal(await f.page.getByRole('button', {name:'升级并验证',exact:true}).count(), 0)
        await f.page.getByText('上次安装详情', {exact:true}).click()
        await f.page.locator('[data-operation]').filter({hasText:'安装未完成'}).waitFor()
        const task = f.page.locator('[data-upgrade-task]:visible').last()
        await task.getByRole('button', { name: '查看技术详情', exact: true }).click()
        await task.getByText('fixture stops before installation', { exact: true }).waitFor()
        await task.getByRole('button', { name: '查看诊断', exact: true }).click()
        const diagnostics = f.page.getByRole('dialog', { name: '升级诊断' })
        await diagnostics.getByText('技术日志', { exact: true }).click()
        await assertLocatorInnerText(diagnostics.locator('pre'), /fixture stops before installation/)
        await diagnostics.getByRole('button', { name: '关闭', exact: true }).click()
      } else {
        if (state === 'failed') { assert.equal(await f.page.getByRole('button', {name:'启动 iCode',exact:true}).isEnabled(), false);assert.equal(await f.page.getByRole('button', {name:'管理 Agent 配置',exact:true}).isEnabled(), false) }
        await f.page.getByRole('button', {name:'实例管理',exact:true}).click()
        await f.page.locator('[data-maintenance-body] [data-current-version]').waitFor()
        const upgrade=f.page.locator('[data-maintenance-body] [data-form] button[type=submit]')
        await f.page.waitForFunction(() => (document.querySelector('[data-maintenance-body] [data-form] select[name=version]') as HTMLSelectElement)?.options.length > 0)
        assert.equal(await upgrade.isEnabled(), false)
        if(state==='failed')await assertLocatorInnerText(f.page.locator('[data-maintenance-body]'), /test permission denied/)
      }
    } finally { await f.close() }
  }

})

caseTest('An externally uninstalled iCode keeps the record visible and offers reinstall instead of a discovery failure', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const runtime = initial()
  runtime.installed = false; runtime.versionKnown = false; runtime.version = undefined
  runtime.discovery = { state: 'none', installations: [], selected: entryA, missingSelected: true }
  const f = await fixture(runtime)
  try {
    await assertLocatorInnerText(f.page.locator('[data-object-state]'), '尚未安装 · 上次接入路径已不存在，可重新安装')
    assert.equal(await f.page.getByRole('button', { name: '安装 iCode', exact: true }).isEnabled(), true, 'the reinstall entry is available after an external uninstall')
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.locator('[data-maintenance-body] [data-status]').getByText('上次接入的 /test/chrys-a 已不在本机', { exact: false }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: '升级 iCode', exact: true }).count(), 0)
    await f.page.locator('[data-maintenance-body] [data-form]').waitFor()
    await f.page.getByRole('button', { name: '读取安装版本', exact: true }).click()
    await f.page.waitForFunction(() => (document.querySelector('[data-maintenance-body] [data-form] select[name=version]') as HTMLSelectElement)?.value === '1.1.0')
    assert.equal(await f.page.locator('[data-maintenance-body] [data-form] button[type=submit]').isEnabled(), true, 'the maintenance install form is not gated by a discovery failure')
    assert.equal(f.requests.filter(item => item.action === 'upgrade').length, 0)
  } finally { await f.close() }

})

caseTest('Unattached multiple iCode installations present a clean attach guide instead of locked choice prompts', {
  category: 'unit', reason: 'With two discovered Windows launchers and zero attached instances, #agent displays a single unattached guide that opens Add Agent rather than dumping locked choice cards or mutating selected-chrys.', timeout: 60_000,
}, async () => {
  const runtime = initial()
  runtime.platform = 'windows-x86_64'
  const entry = 'C:\\Tools\\chrys\\bin\\icode.exe'
  runtime.installed = false
  runtime.versionKnown = false
  runtime.version = undefined
  runtime.discovery = { state: 'multiple', installations: [installation(entry), installation('C:\\Tools\\alt\\bin\\icode.exe')] }
  const f = await fixture(runtime)
  try {
    await assertLocatorInnerText(f.page.locator('[data-object-state]'), '未接入 Teams')
    assert.equal(await f.page.getByRole('button', { name: '选择此实例', exact: true }).count(), 0)
    await f.page.getByRole('button', { name: '接入已有 iCode', exact: true }).click()
    await f.page.locator('[data-add-panel]').waitFor()
    await f.page.getByRole('radio', { name: 'iCode · ' + entry, exact: true }).check()
    await f.page.locator('[data-adoption-submit]').click()
    await f.page.getByRole('button', { name: '确认接入', exact: true }).click()
    await f.page.getByText('已接入：' + entry, { exact: true }).waitFor()
    assert.deepEqual(f.requests.filter(item => item.action === 'attachment.add'), [{ action: 'attachment.add', id: entry }])
    assert.equal(f.requests.some(item => ['select', 'upgrade', 'repair', 'terminal.launch'].includes(String(item.action))), false)
  } finally { await f.close() }
})

caseTest('A missing selection alongside an available alternative requires explicit attachment through Add Agent', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit attachment without auto-attaching or calling select.', timeout: 60_000 }, async () => {

  const runtime = initial()
  runtime.installed = false; runtime.versionKnown = false; runtime.version = undefined
  runtime.discovery = { state: 'multiple', installations: [installation(entryB)], selected: entryA, missingSelected: true }
  const f = await fixture(runtime)
  try {
    await assertLocatorInnerText(f.page.locator('[data-object-state]'), '原实例已失效')
    assert.equal(await f.page.getByRole('button', { name: '选择此实例', exact: true }).count(), 0)
    await f.page.getByRole('button', { name: '接入已有 iCode', exact: true }).click()
    await f.page.locator('[data-add-panel]').waitFor()
    await f.page.getByRole('radio', { name: 'iCode · ' + entryB, exact: true }).check()
    await f.page.locator('[data-adoption-submit]').click()
    await f.page.getByRole('button', { name: '确认接入', exact: true }).click()
    await f.page.getByText('已接入：' + entryB, { exact: true }).waitFor()
    assert.deepEqual(f.requests.filter(item => item.action === 'attachment.add'), [{ action: 'attachment.add', id: entryB }])
    assert.equal(f.requests.some(item => item.action === 'select'), false)
  } finally { await f.close() }

})

caseTest('A detached but still installed iCode stays visible with a re-attach entry instead of an install offer', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    f.control.removed = [entryA, entryB]
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await f.page.locator('[data-object-state]').getByText('未接入 Teams', { exact: false }).waitFor()
    assert.equal(await f.page.getByRole('button', { name: '安装 iCode', exact: true }).count(), 0, 'a detached installation is not offered as a fresh install')
    assert.equal(await f.page.getByRole('button', { name: '启动 iCode', exact: true }).isVisible(), false, 'a detached installation cannot be launched')
    assert.equal(await f.page.getByRole('button', { name: '重新接入', exact: true }).isEnabled(), true, 'the re-attach entry is offered')
    assert.equal(await f.page.locator('[data-config-summary]').isVisible(), false, 'no configuration entry for a detached installation')
    assert.equal(f.requests.filter(item => item.action === 'upgrade').length, 0, 'detached state never triggers an install')
    await f.page.getByRole('button', { name: '重新接入', exact: true }).click()
    await f.page.locator('[data-object-state]').getByText('已安装', { exact: false }).waitFor()
    assert.equal(f.requests.filter(item => item.action === 'attachment.add').length, 1)
    assert.equal(await f.page.getByRole('button', { name: '启动 iCode', exact: true }).isEnabled(), true, 'the restored card launches the same installation')
  } finally { await f.close() }

})

caseTest('A failed uninstall leaves the maintenance panel recoverable when the dialog reopens', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    f.control.uninstallFails = true
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.locator('[data-maintenance-body] [data-current-version]').waitFor()
    await f.page.locator('[data-maintenance-body] [data-settings-fold=advanced] > summary').click()
    await f.page.locator('[data-maintenance-body] [data-uninstall]').click()
    await f.page.getByRole('button', { name: '卸载此实例', exact: true }).click()
    await f.page.locator('[data-maintenance-body] [data-feedback]').getByText('请求结果未取得', { exact: false }).waitFor()
    assert.equal(await f.page.locator('[data-maintenance-body] [data-uninstall]').isEnabled(), false, 'a failed request leaves the panel uncertain with disabled actions')
    assert.equal(await f.page.locator('[data-maintenance-body] [data-refresh]').isVisible(), false, 'the maintenance view hides the in-panel refresh button')
    await f.page.getByRole('button', { name: '关闭实例管理', exact: true }).click()
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.waitForFunction(() => !(document.querySelector('[data-maintenance-body] [data-uninstall]') as HTMLButtonElement)?.disabled)
    assert.equal(await f.page.locator('[data-maintenance-body] [data-uninstall]').isEnabled(), true, 'reopening the dialog restores the uninstall button from the real current state')
    assert.equal(f.requests.filter(item => item.action === 'status').length >= 3, true, 'the reopen path re-reads the status through the guarded refresh')
    assert.equal(f.requests.filter(item => item.action === 'uninstall').length, 1)
  } finally { await f.close() }

})

caseTest('A failed maintenance request offers an in-panel recovery button without reopening the dialog', { category: 'unit', reason: 'Verifies the maintenance dialog provides an inline recovery button when a request enters the uncertain state.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    f.control.uninstallFails = true
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.locator('[data-maintenance-body] [data-current-version]').waitFor()
    await f.page.locator('[data-maintenance-body] [data-settings-fold=advanced] > summary').click()
    await f.page.locator('[data-maintenance-body] [data-uninstall]').click()
    await f.page.getByRole('button', { name: '卸载此实例', exact: true }).click()
    await f.page.locator('[data-maintenance-body] [data-feedback]').getByText('请求结果未取得', { exact: false }).waitFor()
    const recover = f.page.locator('[data-maintenance-body] [data-recover-refresh]')
    await recover.waitFor()
    assert.equal(await recover.isEnabled(), true, 'the inline recovery button stays enabled during uncertain state')
    await recover.click()
    await f.page.waitForFunction(() => !(document.querySelector('[data-maintenance-body] [data-uninstall]') as HTMLButtonElement)?.disabled)
    assert.equal(await f.page.locator('[data-maintenance-body] [data-runtime-recovery]').isHidden(), true, 'the recovery card clears once status is re-verified')
  } finally { await f.close() }

})

caseTest('A reopen while a request is in flight still refreshes after that request fails', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.locator('[data-maintenance-body] [data-current-version]').waitFor()
    f.control.holdUninstall = true; f.control.uninstallFails = true
    await f.page.locator('[data-maintenance-body] [data-settings-fold=advanced] > summary').click()
    await f.page.locator('[data-maintenance-body] [data-uninstall]').click()
    await f.page.getByRole('button', { name: '卸载此实例', exact: true }).click()
    await f.control.uninstallHeldGate
    await f.page.getByRole('button', { name: '关闭实例管理', exact: true }).click()
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.locator('[data-maintenance-body] [data-uninstall]').waitFor()
    assert.equal(await f.page.locator('[data-maintenance-body] [data-uninstall]').isEnabled(), false, 'the panel stays uncertain while the request is in flight')
    f.control.releaseUninstall!()
    await f.page.waitForFunction(() => !(document.querySelector('[data-maintenance-body] [data-uninstall]') as HTMLButtonElement)?.disabled)
    assert.equal(await f.page.locator('[data-maintenance-body] [data-uninstall]').isEnabled(), true, 'the deferred reopen refresh recovers the panel without another close/reopen')
    assert.equal(f.requests.filter(item => item.action === 'uninstall').length, 1)
    assert.equal(f.requests.filter(item => item.action === 'status').length >= 3, true, 'the deferred refresh re-reads the status after the failed mutation')
  } finally { await f.close() }

})

caseTest('Manual status refresh reaches iCode discovery and uv migration confirmation explains the method change', { category: 'unit', reason: 'UI routing and confirmation rendering use the real adapters without invoking native installations.', timeout: 60_000 }, async () => {
  const status = initial()
  status.discovery!.installations[0].method = 'uv'
  const f = await fixture(status)
  try {
    const before = f.requests.filter(item => item.action === 'status' && item.fresh === true).length
    await f.page.getByRole('button', { name: '检查状态', exact: true }).click()
    await waitFor(() => f.requests.filter(item => item.action === 'status' && item.fresh === true).length, count => count > before, 'forced installation refresh')
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.getByRole('button', { name: '检查更新', exact: true }).click()
    await f.page.getByRole('button', { name: '升级到 1.1.0', exact: true }).click()
    const dialog = f.page.getByRole('dialog').filter({ hasText: '确认升级 iCode' }).first()
    await assertLocatorInnerText(dialog, /uv → 离线包安装/)
    await assertLocatorInnerText(dialog, /离线包安装/)
    await assertLocatorInnerText(dialog, /可能需要联网访问包源/)
    assert.equal(f.requests.some(item => item.action === 'upgrade'), false, 'opening the confirmation does not start a migration')
  } finally { await f.close() }
})

caseTest('Maintenance confirmation freezes instance and version even when a status refresh changes the selected installation', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    await f.page.getByRole('button', {name:'实例管理',exact:true}).click()
    await f.page.getByRole('button', {name:'检查更新',exact:true}).click()
    await f.page.getByRole('button', {name:'升级到 1.1.0',exact:true}).click()
    await assertLocatorInnerText(f.page.getByRole('dialog').filter({ hasText: '确认升级 iCode' }).first(), /chrys-a/)
    f.control.runtime.discovery!.installations = [installation(entryB)]
    f.control.releaseVersion='1.2.0'
    await f.page.evaluate(() => document.querySelector<HTMLButtonElement>('[data-maintenance-body] [data-refresh]')!.click())
    await f.page.getByText('维护所属 iCode 实例已不在本机', {exact:false}).waitFor({state:'attached'})
    await f.page.getByRole('button', {name:'升级并验证',exact:true}).click()
    await f.page.locator('[data-maintenance-body] [data-status]').getByText('维护所属 iCode 实例已不在本机', {exact:false}).waitFor()
    assert.equal(await f.page.locator('[data-maintenance-body] [data-form] select[name=version]').inputValue(),'1.1.0')
    assert.equal(await f.page.locator('[data-maintenance-body] [data-form] button[type=submit]').isEnabled(),false)
    assert.equal(f.requests.some(item => item.action==='upgrade'),false)
    assert.equal(f.requests.some(item => item.action==='select'),false)
    assert.equal(f.control.runtime.operation, undefined)
    await assertLocatorInnerText(f.page.locator('[data-maintenance-body] [data-status]'), /维护所属 iCode 实例已不在本机/)
  } finally { await f.close() }

})

caseTest('Compact instance chooser and unified configuration fit desktop and narrow views', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture(initial(),4)
  try {
    await f.page.setViewportSize({width:1440,height:1000})
    await f.page.locator('[data-all]').click()
    assert.equal(await f.page.locator('[data-results] button').count(), 7)
    await f.page.getByLabel('搜索 Agent', {exact:true}).fill('Test Agent 3')
    assert.equal(await f.page.locator('[data-results] button').count(), 1)
    await f.page.locator('[data-results] button').press('Enter')
    await assertLocatorInnerText(f.page.locator('[data-object-name] [data-title]'), 'Test Agent 3')
    assert.equal(await f.page.locator('[data-all-panel]').isVisible(), false)
    await selectAgent(f.page,'chrys')
    assert.equal(await f.page.locator('[data-config-entry]').count(), 6)
    await f.page.getByRole('button', {name:'管理 Agent 配置',exact:true}).click()
    await f.page.locator('[data-configuration-editor] [data-title]').getByText('Code', {exact:true}).waitFor()
    assert.equal(await f.page.locator('[data-configuration-editor] > [data-tabs] button').count(), 6)
    assert.equal(await f.page.locator('[data-config-dialog]').evaluate(e=>{const b=e.getBoundingClientRect();return b.left>=0&&b.top>=0&&b.right<=innerWidth&&b.bottom<=innerHeight}),true)
    await f.page.keyboard.press('Escape')
    assert.equal(await f.page.evaluate(()=>document.activeElement?.getAttribute('data-config-entry')),'agent')
    await f.page.setViewportSize({width:420,height:800})
    assert.equal(await f.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    await f.page.getByRole('button', {name:'管理 Agent 配置',exact:true}).click()
    assert.equal(await f.page.locator('[data-config-dialog]').evaluate(e=>e.scrollWidth<=e.clientWidth),true)
    assert.equal(f.requests.some(item=>['terminal.launch','upgrade','locate','instance.adopt'].includes(String(item.action))),false)
    const evidence=await mkdtemp(join(tmpdir(),'teams-agent-layout-evidence-'))
    try {
      await f.page.screenshot({path:join(evidence,'adapter-narrow.png'),fullPage:true})
    } finally {
      await rm(evidence, { recursive: true, force: true })
    }
  } finally { await f.close() }

})

caseTest('Codex file picker preserves input on cancel, error and type switches and checks a selected EXE', {category:'unit',reason:'The real adoption UI drives short start/status/cancel requests across a 61-second virtual wait, rejects late window results and retains manual input.',timeout:30000},async()=>{
  const f=await fixture(initial(),0,true)
  let mode='held',next=0,statusReads=0
  const cancelled:string[]=[],modes=new Map<string,string>()
  try{
    await f.page.route('**/api/**',async route=>{
      const body=route.request().postDataJSON() as Record<string,unknown>|null
      if(body?.action==='terminal.list')return route.fulfill({json:{result:{context:{platform:'win32',filePickerAvailable:true,cwd:'/test',terminals:[]}}}})
      if(body?.action==='terminal.agent-file.start'){const pickerId=String(++next);modes.set(pickerId,mode);return route.fulfill({json:{result:{pickerId,state:'waiting'}}})}
      if(body?.action==='terminal.agent-file.cancel'){cancelled.push(String(body.pickerId));return route.fulfill({json:{result:{state:'cancelled'}}})}
      if(body?.action!=='terminal.agent-file.status')return route.continue()
      statusReads++;const current=modes.get(String(body.pickerId))
      const result=current==='error'?{state:'failed',error:'picker permission denied'}:current==='cancel'?{state:'cancelled'}:current==='selected'?{state:'selected',path:'C:\\Agent install\\ChatGPT.exe'}:{state:'waiting'}
      return route.fulfill({json:{result}})
    })
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'Codex',exact:true}).click()
    const input=f.page.getByLabel('Codex 安装路径',{exact:true}),choose=f.page.getByRole('button',{name:'选择文件',exact:true})
    await choose.waitFor();await input.fill('C:\\manual\\codex.exe')
    await f.page.clock.install();await choose.click()
    await f.page.getByRole('button',{name:'取消选择',exact:true}).waitFor()
    await f.page.clock.fastForward(301_000)
    assert.ok(statusReads>0);assert.equal(await input.inputValue(),'C:\\manual\\codex.exe')
    assert.equal(await f.page.getByRole('button',{name:'取消选择',exact:true}).isVisible(),true)
    await f.page.getByLabel('Codex 安装类型',{exact:true}).selectOption('app')
    modes.set('1','selected');await f.page.clock.resume()
    await choose.waitFor();assert.ok(cancelled.includes('1'))
    assert.equal(await input.inputValue(),'C:\\manual\\codex.exe');assert.equal(f.requests.some(command=>command.action==='codex.inspect'),false)
    const completePicker=async(outcome:'cancel'|'error'|'selected')=>{
      mode=outcome
      const pickerId=String(next+1)
      const cleanup=f.page.waitForRequest(request=>{
        const body=request.postDataJSON()
        return body?.action==='terminal.agent-file.cancel'&&body.pickerId===pickerId
      })
      await choose.click()
      await cleanup
      await choose.waitFor()
    }
    await completePicker('cancel');assert.equal(await input.inputValue(),'C:\\manual\\codex.exe')
    await completePicker('error');await f.page.getByText('picker permission denied',{exact:false}).waitFor();assert.equal(await input.inputValue(),'C:\\manual\\codex.exe')
    await completePicker('selected');await f.page.getByRole('button',{name:'接入此安装',exact:true}).waitFor()
    assert.equal(await input.inputValue(),'C:\\Agent install\\ChatGPT.exe');assert.deepEqual(f.requests.find(command=>command.action==='codex.inspect'),{action:'codex.inspect',kind:'app',entry:'C:\\Agent install\\ChatGPT.exe'})
    mode='held';await choose.click();await f.page.getByRole('button',{name:'取消选择',exact:true}).waitFor()
    const closed=f.page.waitForRequest(request=>request.postDataJSON()?.action==='terminal.agent-file.cancel')
    await f.page.getByRole('button',{name:'关闭添加 Agent',exact:true}).click();await closed
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click();await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'Codex',exact:true}).click()
    await choose.waitFor();assert.equal(await input.inputValue(),'C:\\Agent install\\ChatGPT.exe')
    await choose.click();await f.page.getByRole('button',{name:'取消选择',exact:true}).waitFor()
    const unmounted=f.page.waitForRequest(request=>request.postDataJSON()?.action==='terminal.agent-file.cancel')
    await f.page.evaluate('window.unmountAgent()');await unmounted
  }finally{await f.close()}
})

caseTest('Codex add flow separates CLI inspection, adoption and App opening', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture(initial(),0,true)
  try {
    await f.page.getByRole('button', {name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'Codex',exact:true}).click()
    await f.page.getByRole('button', {name:'查找本机安装',exact:true}).click()
    await f.page.getByRole('button', {name:'cli · /test/bin/codex',exact:true}).click()
    await f.page.getByText('CLI · 0.153.0 · ready',{exact:true}).waitFor()
    assert.equal(f.requests.some(item=>item.action==='instance.adopt'),false)
    await f.page.getByRole('button', {name:'接入此安装',exact:true}).click()
    await f.page.getByRole('button', {name:'接入 Teams',exact:true}).click()
    await f.page.waitForFunction(()=>document.querySelector('[data-results]')?.textContent?.includes('/test/bin/codex'))
    await f.page.locator('[data-refresh]:not(:disabled)').waitFor()
    assert.deepEqual(f.requests.find(item=>item.action==='instance.adopt'),{action:'instance.adopt',kind:'cli',entry:'/test/bin/codex',expectedTarget:'/test/bin/codex',expectedVersion:'0.153.0'})
    await selectAgent(f.page,'/test/bin/codex')
    assert.equal(await f.page.locator('[data-config-entry]').count(),6)
    await assertLocatorInnerText(f.page.locator('[data-config-entry="skill"]'), /版本未验证/, 'native summary refresh preserves the version read-only reason')
    assert.equal(await f.page.locator('[data-config-entry="skill"]').isEnabled(),true)
    f.codexSkillControl.hold = true
    await f.page.getByRole('button',{name:'管理 Skill 配置',exact:true}).click()
    await f.page.locator('[data-configuration-editor] [data-list] button').filter({hasText:'test-skill'}).waitFor()
    assert.equal(await f.page.locator('[data-configuration-editor] [data-editor]').isVisible(),false,'a visible list is not evidence that the selected document is ready')
    f.releaseCodexSkill()
    await f.page.locator('[data-configuration-editor] [data-editor] [data-title]').filter({hasText:'test-skill'}).waitFor()
    await f.page.locator('[data-configuration-editor] [data-read-only]').filter({hasText:'版本未验证'}).waitFor()
    assert.equal(await f.page.getByLabel('Skill 内容',{exact:true}).inputValue(),'# Test skill')
    assert.equal(await f.page.locator('[data-configuration-editor] [data-actions]').isVisible(),false,'an unverified Codex version renders native Skill settings read-only')
    await assertLocatorInnerText(f.page.locator('[data-configuration-editor] [data-editor-heading] [data-read-only]'), '版本未验证')
    await f.page.keyboard.press('Escape')
    await f.page.getByRole('button',{name:'启动 Codex',exact:true}).click()
    await f.page.getByText('已请求在本机终端打开 codex',{exact:true}).waitFor()
    assert.equal(f.requests.find(item=>item.action==='terminal.launch')?.instanceId,'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'Codex',exact:true}).click()
    await f.page.getByRole('button',{name:'查找本机安装',exact:true}).click()
    await f.page.getByRole('button',{name:'app · /Applications/ChatGPT.app',exact:true}).click()
    await f.page.getByRole('button',{name:'接入此安装',exact:true}).click()
    await f.page.getByRole('button',{name:'接入 Teams',exact:true}).click()
    await selectAgent(f.page,'/Applications/ChatGPT.app')
    await f.page.locator('[data-refresh]:not(:disabled)').waitFor()
    assert.equal(await f.page.getByRole('button',{name:'管理 Agent 配置',exact:true}).isEnabled(),false)
    await f.page.getByRole('button',{name:'启动 Codex',exact:true}).click()
    await f.page.getByText('已请求在本机终端打开 codex',{exact:true}).waitFor()
    assert.equal(f.requests.filter(item=>item.action==='terminal.launch').at(-1)?.instanceId,'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb')
    assert.equal(f.requests.some(item=>item.action==='codex.session.send'),false)
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click();await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'Codex',exact:true}).click()
    f.control.codexDiscoveryFailed=true;await f.page.getByRole('button',{name:'查找本机安装',exact:true}).click()
    await f.page.getByText(/^test Codex discovery failure（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    await assertLocatorInnerText(f.page.locator('[data-object-name] [data-title]'), 'Codex · App 1.0.0')
  } finally { await f.close() }

})

caseTest('Uninstalled iCode retains task actions even when another installation is discovered', {
  category: 'unit', reason: 'The original installation can disappear during maintenance. Keep the task accessible without selecting an unrelated installation.', timeout: 60000,
}, async () => {
  for (const scenario of ['first', 'missing', 'failed', 'other', 'selected-other', 'unknown'] as const) {
    const runtime = initial()
    runtime.installed = scenario === 'selected-other' || scenario === 'unknown'
    runtime.versionKnown = runtime.installed
    if (!runtime.installed) runtime.version = undefined
    runtime.discovery = runtime.installed ? { state: 'single', installations: [installation(entryB)], selected: entryB }
      : scenario === 'failed' ? { state: 'failed', installations: [], error: 'probe failed' }
      : scenario === 'first' ? { state: 'none', installations: [] }
        : { state: scenario === 'other' ? 'multiple' : 'none', installations: scenario === 'other' ? [installation(entryB)] : [], selected: entryA, missingSelected: true }
    runtime.operation = { id: 'lost-task', state: 'installing', installationEffect: 'unverified', installationEntry: entryA, cleanupComplete: false, toVersion: '1.1.0', startedAt: new Date().toISOString() }
    if (scenario === 'unknown') delete runtime.operation.installationEntry
    if (scenario === 'missing') runtime.operation.recoveryTarget = { entry: entryA, dataOperationId: 'lost-task', identity: { directory: 'original', launcher: null } }
    const f = await fixture(runtime)
    try {
      const summary = f.page.locator('[data-maintenance-overview] [data-maintenance-summary]')
      if (runtime.discovery.installations.length) {
        await assertLocatorCount(summary, 0)
        await selectAgent(f.page, 'iCode · 上次升级')
        assert.equal(f.requests.some(item => item.action === 'select'), false)
      } else await summary.getByRole('button', { name: '查看升级', exact: true }).click()
      const task = f.page.locator('[data-maintenance-dialog] [data-upgrade-task]:visible')
      await assertLocatorVisible(task.getByRole('button', { name: '检查安装状态', exact: true }))
      await task.getByRole('button', { name: '查看技术详情', exact: true }).click()
      await assertLocatorVisible(task.getByRole('button', { name: '查看诊断', exact: true }))
      await assertLocatorCount(task.getByRole('button', { name: '重新安装', exact: true }), scenario === 'missing' ? 1 : 0)
      await assertLocatorCount(task.getByRole('button', { name: '恢复安装', exact: true }), 0)
      await assertLocatorText(task, scenario === 'unknown' ? /历史记录未提供安装位置/ : /chrys-a/)
      assert.equal(f.requests.some(item => ['upgrade', 'operation-reconcile', 'operation-terminate'].includes(String(item.action))), false)
    } finally { await f.close() }
  }
})

caseTest('An explicitly reattached iCode still has a maintenance entry when its launcher disappears', {
  category: 'unit', reason: 'A previous adapter-wide removal must not discard a task for a subsequently attached launcher.', timeout: 30000,
}, async () => {
  const runtime = initial()
  const f = await fixture(runtime)
  try {
    f.control.oldAttachment = true
    runtime.installed = false
    runtime.discovery = { state: 'none', installations: [], selected: entryA, missingSelected: true }
    runtime.operation = { id: 'lost-entry', installationEntry: entryA, state: 'installing', installationEffect: 'unverified', cleanupComplete: false, toVersion: '1.1.0', startedAt: new Date().toISOString() }
    await f.page.locator('[data-refresh]').click()
    await waitFor(() => f.requests.filter(item => item.action === 'operation-current').length, count => count >= 2, 'maintenance snapshot after manual refresh')
    await f.page.waitForFunction(() => !(document.querySelector('[data-refresh]') as HTMLButtonElement).disabled)
    await selectAgent(f.page, 'iCode · 上次升级')
    await assertLocatorVisible(f.page.getByRole('button', { name: '检查安装状态', exact: true }))
    assert.equal(f.requests.some(item => item.action === 'attachment.add' || item.action === 'select'), false)
  } finally { await f.close() }
})

caseTest('A damaged package keeps the upgrade, repair and recovery buttons distinct', {
  category: 'unit', reason: 'Render the same download failure under each supported task and check that no unavailable action is suggested.', timeout: 60000,
}, async () => {
  for (const label of ['重试升级', '重试修复', '恢复安装']) {
    const runtime = initial()
    const recovering = label === '恢复安装'
    runtime.operation = {
      id: 'checksum', installationEntry: entryA, toVersion: label === '重试修复' ? '1.0.0' : '1.1.0', startedAt: new Date().toISOString(),
      verificationScope: 'installation', failedStep: 'download', cleanupComplete: true,
      issue: { code: 'package-invalid', step: 'download', message: 'checksum mismatch', guidance: '重新下载' },
      ...(recovering ? {
        state: 'installing', installationEffect: 'unverified', recoveryOf: 'original',
        recoveryTarget: { entry: entryA, dataOperationId: 'original', identity: { directory: 'original', launcher: null } },
      } : { state: 'finished', result: 'failed', installationEffect: 'unchanged', repair: label === '重试修复' }),
    }
    const f = await fixture(runtime)
    try {
      await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
      const card = f.page.locator('[data-maintenance-dialog] [data-upgrade-task]:visible')
      await assertLocatorText(card.locator('[data-task-title]'), '安装包校验失败')
      await assertLocatorEnabled(card.getByRole('button', { name: label, exact: true }))
      await assertLocatorCount(card.getByRole('button', { name: '检查安装状态', exact: true }), recovering ? 1 : 0)
      if (label !== '重试升级') assert.doesNotMatch(await card.innerText(), /重试升级/)
      else {
        f.control.releaseVersion = '1.1.0'
        await f.page.getByRole('button', { name: '检查更新', exact: true }).click()
        await f.page.getByRole('button', { name: '升级到 1.1.0', exact: true }).click()
        const dialog = f.page.getByRole('dialog').filter({ hasText: '确认升级 iCode' }).first()
        await assertLocatorInnerText(dialog, /1\.1\.0/)
        await assertLocatorCount(card.getByText(/网络|下载中断/), 0)
      }
    } finally { await f.close() }
  }
})

caseTest('An upgrade stays on the source while the destination is not yet discovered', {
  category: 'unit', reason: 'Simulate a uv migration changing the launcher between two polls with the same task ID.', timeout: 30000,
}, async () => {
  const runtime = initial()
  runtime.operation = { id: 'migration', installationEntry: entryA, state: 'installing', step: 'install', toVersion: '1.1.0', startedAt: new Date().toISOString() }
  const f = await fixture(runtime)
  try {
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    const card = f.page.locator('[data-maintenance-dialog] [data-upgrade-task]:visible')
    await assertLocatorText(card, /正在安装/)
    runtime.operation = { ...runtime.operation, state: 'installing', step: 'verify', resultEntry: '/new/bin/icode' }
    await assertLocatorText(card.locator('[data-task-title]'), /核对版本与启动/)
    await assertLocatorAttribute(card.getByRole('progressbar'), 'aria-valuetext', '核对版本与启动')
    await assertLocatorText(f.page.locator('[data-maintenance-overview]'), /核对版本与启动/)
    await assertLocatorVisible(card.locator('[data-task-progress-line]'))
  } finally { await f.close() }
})

caseTest('Only a fresh installation read updates the current version after cleanup or rollback', {
  category: 'unit', reason: 'Hold cleanup, simulate an unavailable version read, then change the installation externally in the same window.', timeout: 60000,
}, async () => {
  for (const rollback of [false, true]) {
    const runtime = initial()
    runtime.operation = { id: 'updating', installationEntry: entryA, state: 'installing', step: 'install', fromVersion: '1.0.0', toVersion: '1.1.0', startedAt: new Date().toISOString() }
    const f = await fixture(runtime)
    try {
      const page = f.page, summary = page.locator('[data-maintenance-overview]')
      await page.getByRole('button', { name: '实例管理', exact: true }).click()
      await assertLocatorText(page.locator('[data-current-version]:visible'), /1\.0\.0/)
      f.control.finishingUpgrade = true
      runtime.operation = { ...runtime.operation, state: 'installing', step: rollback ? 'restore' : 'verify', installationEffect: rollback ? 'previous-restored' : 'target-verified', actualVersion: rollback ? '1.0.0' : '1.1.0', cleanupComplete: false }
      await assertLocatorText(summary, rollback ? /正在恢复原版本/ : /核对版本与启动/)
      await assertLocatorDisabled(page.locator('[data-start]'))
      await assertLocatorDisabled(page.locator('[data-maintenance-body] [data-form] button[type=submit]'))
      f.control.statusOffline = true
      runtime.operation = { ...runtime.operation, state: 'finished', step: undefined, result: rollback ? 'rolled-back' : 'completed', cleanupComplete: true }
      if (rollback) {
        runtime.operation.failedStep = 'verify'
        runtime.operation.error = 'iCode startup check failed (1)'
        runtime.operation.recoveryPath = '/test/retained-backup'
      } else {
        await assertUpgradeDisplays(page, /正在同步版本信息/, 'info')
        assert.doesNotMatch(await page.locator('[data-maintenance-body] [data-feedback]').innerText(), /已升级/)
        await assertLocatorDisabled(page.locator('[data-start]'))
      }
      f.control.finishingUpgrade = false
      await assertLocatorText(summary, /暂时无法刷新版本信息/)
      await assertUpgradeDisplays(page, /版本信息待刷新/, 'warning')
      await assertLocatorText(page.locator('[data-current-version]:visible'), /1\.0\.0/)
      await assertLocatorDisabled(page.locator('[data-start]'))
      if (rollback) {
        const card = page.locator('[data-maintenance-body] [data-upgrade-task]')
        assert.doesNotMatch(await card.innerText(), /当前可继续正常使用|iCode startup check failed/)
      } else runtime.version = runtime.discovery!.installations[0].version = '1.1.0'
      f.control.statusOffline = false
      await page.getByRole('button', { name: '重新读取版本', exact: true }).click()
      if (!rollback) {
        await assertLocatorText(page.locator('[data-current-version]:visible'), /1\.1\.0/)
        for (const selector of ['[data-object] [data-title]', '[data-object-state]', '[data-summary]']) await assertLocatorText(page.locator(selector), /1\.1\.0/)
        await assertLocatorHidden(page.locator('[data-update]'))
      } else {
        const card = page.locator('[data-maintenance-body] [data-upgrade-task]')
        await card.getByRole('button', { name: '查看技术详情', exact: true }).click()
        await assertLocatorInnerText(card.locator('[data-technical-detail]'), /停在核验版本与启动/)
        await assertLocatorInnerText(card.locator('[data-technical-detail] pre'), /iCode startup check failed \(1\)\n备份路径：\/test\/retained-backup/)
      }
      await assertLocatorText(summary, rollback ? /已恢复原版本/ : /已升级至 1\.1\.0/)
      await assertUpgradeDisplays(page, rollback ? /已恢复原版本/ : /已升级至 1\.1\.0/, rollback ? 'warning' : 'success', rollback ? /已恢复 1\.0\.0/ : /已升级至 1\.1\.0/)
      await page.getByRole('button', { name: '关闭实例管理', exact: true }).click()
      if (!rollback) await page.getByRole('button', { name: '关闭升级提示', exact: true }).click()
      runtime.version = runtime.discovery!.installations[0].version = rollback ? '1.3.0' : '1.0.0'
      await page.getByRole('button', { name: '检查状态', exact: true }).click()
      await assertLocatorText(page.locator('[data-object] [data-title]'), rollback ? /1\.3\.0/ : /1\.0\.0/)
      assert.equal(f.requests.some(item => item.action === 'upgrade'), false)
    } finally { await f.close() }
  }
})

for (const legacy of [false,true]) caseTest('Recovery confirmation submits the discovered Windows owner of the original task, legacy: ' + legacy, {
  category: 'unit', reason: 'The host checks the selected entry on submission even when the historical task used a different path spelling.', timeout: 30000,
}, async () => {
  const runtime = initial(), entry = 'C:/Tools/iCode/icode.exe', saved = 'c:/tools/icode/icode.exe'
  runtime.platform = 'windows-x86_64'
  runtime.discovery = { state: 'multiple', selected: entry, installations: [installation(entry), installation('D:/Tools/iCode/icode.exe')] }
  runtime.operation = { id: 'recover-owner', state: 'installing', installationEntry: saved, toVersion: '1.1.0', startedAt: new Date().toISOString(),
    installationEffect: 'unverified', verificationScope: legacy ? undefined : 'installation',
    issue: { code: 'installation-unverified', step: 'verify', message: '待检查', guidance: '检查安装' },
    recoveryTarget: { entry: saved, dataOperationId: 'recover-owner', identity: { directory: 'original', launcher: null } } }
  runtime.operationOwner = resolveOperationOwner(runtime.operation, runtime.discovery.installations, 'win32')
  const f = await fixture(runtime)
  try {
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    const label = legacy ? '重新安装' : '恢复安装'
    if (legacy) {
      await f.page.getByText('旧版 Teams 的安装任务未完成', {exact:true}).first().waitFor()
      await f.page.getByRole('button', { name: '放弃任务', exact: true }).waitFor()
    }
    await f.page.getByRole('button', { name: label, exact: true }).click()
    if (legacy) await f.page.getByText(/新安装不再比对旧任务的配置快照/).waitFor()
    assert.equal(f.requests.some(item => item.action === 'upgrade'), false)
    await f.page.getByRole('button', { name: '确认' + label, exact: true }).click()
    await waitFor(() => f.requests.filter(item => item.action === 'upgrade').length, count => count === 1, 'confirmed recovery request')
    const request = f.requests.find(item => item.action === 'upgrade')!
    assert.equal(request.expectedEntry, entry)
    assert.equal(request.recoveryOf, 'recover-owner')
    assert.equal(request.acknowledged, true)
  } finally { await f.close() }
})

caseTest('Maintenance belongs to the matching Windows installation across Agent and path changes', {
  category: 'unit', reason: 'A saved Windows task must follow its discovered entry without affecting another installation or adapter.', timeout: 30000,
}, async () => {
  const runtime = initial()
  const first = 'C:/Tools/iCode/icode.exe', second = 'D:/Tools/iCode/icode.exe'
  runtime.platform = 'windows-x86_64'
  runtime.discovery = { state: 'multiple', selected: first, installations: [installation(first), installation(second)] }
  runtime.operation = { id: 'windows-task', state: 'finished', result: 'completed', installationEntry: String.raw`c:\tools\bin\..\icode\icode.exe`, toVersion: '1.0.0', actualVersion: '1.0.0', installationEffect: 'target-verified', cleanupComplete: true, startedAt: new Date().toISOString() }
  runtime.operationOwner = resolveOperationOwner(runtime.operation, runtime.discovery.installations, 'win32')
  const f = await fixture(runtime)
  try {
    f.control.attached = [first, second]
    await f.page.locator('[data-refresh]').click()
    await f.page.waitForFunction(() => !(document.querySelector('[data-refresh]') as HTMLButtonElement).disabled)
    const summary = f.page.locator('[data-maintenance-overview] [data-maintenance-summary]')
    await assertLocatorText(summary, /已升级至 1\.0\.0/)
    runtime.version = '1.2.0'
    runtime.discovery.installations[0].version = '1.2.0'
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await assertLocatorText(f.page.locator('[data-current-version]:visible'), /1\.2\.0/)
    await selectAgent(f.page, 'pi')
    await assertLocatorCount(summary, 0)
    await selectAgent(f.page, second)
    await assertLocatorText(f.page.locator('[data-summary]'), /D:\/Tools/)
    await assertLocatorCount(summary, 0)
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await assertLocatorVisible(f.page.locator('[data-current-version]:visible'))
    await assertLocatorHidden(f.page.locator('[data-maintenance-dialog] [data-upgrade-task]'))
    await selectAgent(f.page, first)
    await assertLocatorText(summary, /已升级至 1\.0\.0/)
    await f.page.getByRole('button', { name: '关闭升级提示', exact: true }).click()
    await f.page.reload()
    await assertLocatorText(f.page.locator('[data-summary]'), /C:\/Tools/)
    await assertLocatorCount(summary, 0)
    assert.equal(f.requests.some(item => item.action === 'upgrade'), false)
  } finally { await f.close() }
})

caseTest('A bounded upgrade snapshot displays the entire installation plan without selecting sessions', {
  category: 'unit', reason: 'The real task card must fetch the complete consent list when the saved snapshot omits processes.', timeout: 30_000,
}, async () => {
  const runtime = initial(), at = new Date().toISOString()
  const rows: ChrysProcessBlocker[] = Array.from({ length: 65 }, (_, index) => ({
    pid: 200 + index, executable: 'icode.exe', reason: 'injected',
    sessions: [{ id: 'session-' + index, title: '会话 ' + index, cwd: '/work/path-' + index }],
  }))
  const longPath = 'C:/work/' + 'long-project-name-'.repeat(5) + '/release'
  rows[64].sessions!.push({ id: 'second', title: '同进程另一会话', cwd: longPath })
  runtime.operation = { id: 'many-sessions', state: 'preparing', step: 'wait', toVersion: '1.1.0', fromVersion: '1.0.0',
    installationEntry: entryA, installationEffect: 'unchanged', startedAt: at, idleWait: {
      owner: entryA, startedAt: at, checkedAt: at, deadline: at, blockers: rows.slice(0, 64), totalSessions: 66,
    } }
  const f = await fixture(runtime)
  try {
    f.control.completePlan = rows
    const strip = f.page.locator('[data-maintenance-overview] [data-maintenance-summary]')
    await strip.getByRole('button', { name: '查看升级' }).click()
    const card = f.page.locator('[data-upgrade-task]')
    await card.getByRole('button', { name: '退出会话并继续升级' }).waitFor()
    await assertLocatorText(card.locator('[data-task-title]'), '需要退出 66 个会话')
    const list = card.getByRole('list', { name: '阻塞升级的会话' })
    await assertLocatorCount(list.getByRole('listitem'), 66)
    await assertLocatorCount(card.getByRole('checkbox'), 0)
    await assertLocatorCount(card.getByRole('button', { name: '查看全部会话' }), 0)
    await f.page.screenshot({ path: 'coverage/icode-upgrade-many-sessions.png' })
    for (const width of [1280, 390]) {
      await f.page.setViewportSize({ width, height: 720 })
      const last = list.getByRole('listitem').last()
      await last.scrollIntoViewIfNeeded()
      await assertLocatorInnerText(last, /同进程另一会话/)
      await assertLocatorVisible(last.getByText(longPath, { exact: true }))
      assert.ok(await list.evaluate(element => element.scrollTop > 0 && element.scrollWidth <= element.clientWidth))
      assert.ok(await f.page.locator('[data-maintenance-body] [data-settings-row=version]').evaluate(element => element.scrollHeight <= element.clientHeight && element.scrollWidth <= element.clientWidth))
    }
    assert.deepEqual(f.requests.filter(item => item.action === 'operation-process-plan').map(item => item.scope), ['installation'])
    assert.equal(f.requests.some(item => item.action === 'operation-terminate'), false)
  } finally { await f.close() }
})

caseTest('An upgrade with only a registered session protected from forced termination still offers one graceful exit', {
  category: 'unit', reason: 'The real task card uses a controlled transport to verify that an unverified lock does not prevent normal exit.', timeout: 30_000,
}, async () => {
  const runtime = initial(), at = new Date().toISOString()
  runtime.operation = { id: 'graceful-only', state: 'preparing', step: 'wait', toVersion: '1.1.0', fromVersion: '1.0.0',
    installationEntry: entryA, installationEffect: 'unchanged', startedAt: at, idleWait: {
      owner: entryA, startedAt: at, checkedAt: at, deadline: at, blockers: [
        { pid:104, executable:'icode.exe', reason:'injected', sessions:[{ id:'3320093d-497a-4000-8100-123456789abc', title:'整理升级用例', cwd:'/work/icode-teams' }] },
      ],
    } }
  const f = await fixture(runtime)
  try {
    await f.page.locator('[data-maintenance-overview] [data-maintenance-summary]').getByRole('button', { name: '查看升级' }).click()
    const task = f.page.locator('[data-upgrade-task]')
    const exit = task.getByRole('button', { name:'退出会话并继续升级', exact:true })
    await exit.waitFor()
    await assertLocatorCount(task.locator('[data-manual-exit]'), 0)
    await assertLocatorCount(task.getByText(/请在原终端/), 0)
    await exit.click()
    await task.getByText('正在安装', { exact:true }).waitFor()
    await assertLocatorCount(task.locator('[data-upgrade-session-list]'), 0)
    assert.deepEqual(f.requests.filter(item => item.action === 'operation-terminate').map(item => item.planId), ['installation-confirmed'])
  } finally { await f.close() }
})

caseTest('Upgrade task stays visible across configuration and maintenance without replacing drafts or duplicating polling', { category: 'unit', reason: 'Real adapter and management surfaces share a controlled operation while retaining an unsaved native configuration draft; transport counts exclude full discovery from polling.', timeout: 30_000 }, async () => {
  const runtime = initial(), at = new Date().toISOString()
  const f = await fixture(runtime)
  try {
    await f.page.getByRole('button',{name:'管理 Agent 配置',exact:true}).click()
    await f.page.locator('[data-configuration-editor] [data-title]').getByText('Code',{exact:true}).waitFor()
    await f.page.locator('[data-configuration-editor] [data-raw] summary').click()
    const source=f.page.locator('[data-configuration-editor] [data-content]')
    await source.fill(JSON.stringify({...JSON.parse(await source.inputValue()),instructions:'Keep this draft during upgrade'}))
    f.control.runtime.operation = { id: 'visible-upgrade', state: 'preparing', step: 'wait', toVersion: '1.1.0', fromVersion: '1.0.0', installationEntry: entryA, installationEffect: 'unchanged', startedAt: at, idleWait: { owner:'fixture',startedAt:at,checkedAt:at,deadline:at,blockers:[
    {pid:101,executable:'icode.exe',reason:'injected',sessions:[{id:'3320093d-497a-4000-8100-123456789abc',title:'整理升级用例',cwd:'/work/icode-teams'}]},
    {pid:102,executable:'chrys-runtime.exe',reason:'injected',sessions:[{id:'a73c2810-6c05-4000-8200-123456789abc',title:'核对发布清单',cwd:'/work/release'}]},
    {pid:103,executable:'icode.exe',reason:'injected',sessions:[{id:'3716b1ae-aacd-4000-8300-123456789abc',title:'检查配置',cwd:'/work/settings'}]},
  ] } }
    await f.page.evaluate(() => document.querySelector<HTMLButtonElement>('[data-agent-page-head] [data-refresh]')!.click())
    await f.page.locator('[data-maintenance-strip]').getByText('需要退出 3 个会话，退出后自动继续。',{exact:true}).waitFor()
    await assertLocatorCount(f.page.locator('[data-maintenance-steps]'), 0)
    await assertLocatorDisabled(f.page.locator('[data-config-entry=agent]'))
    await assertLocatorDisabled(f.page.locator('[data-start]'))
    await f.page.locator('[data-maintenance-strip]').getByRole('button',{name:'查看升级',exact:true}).click()
    await f.page.locator('[data-upgrade-task]').locator('[data-task-title]').getByText('需要退出 3 个会话',{exact:true}).waitFor()
    const before=f.requests.filter(item=>item.action==='status').length, polls=f.requests.filter(item=>item.action==='operation-current').length
    await waitFor(()=>f.requests.filter(item=>item.action==='operation-current').length,count=>count>=polls+2,'task reader continues')
    assert.equal(f.requests.filter(item=>item.action==='status').length,before,'active task reads never run discovery')
    const task = f.page.locator('[data-upgrade-task]')
    await assertLocatorCount(task.getByRole('button',{name:'强制退出并继续升级',exact:true}), 0)
    const evidence = await mkdtemp(join(tmpdir(), 'icode-upgrade-ui-'))
    const sessions = task.getByRole('list', { name: '阻塞升级的会话' })
    await assertLocatorCount(sessions.getByRole('listitem'), 3)
    const manual = sessions.getByText('需手动退出', { exact: true })
    await assertLocatorCount(manual, 0)
    const protectedRow = sessions.getByRole('listitem').nth(1)
    await assertLocatorVisible(protectedRow.getByText('核对发布清单', { exact: true }))
    await assertLocatorCount(protectedRow.getByRole('note'), 0)
    await assertLocatorCount(task.getByRole('button', { name: '查看全部会话' }), 0)
    await assertLocatorAttribute(task.getByRole('progressbar'), 'aria-valuetext', '等待退出')
    await assertLocatorVisible(task.getByText(/未保存的内容可能丢失/))
    await f.page.screenshot({ path: join(evidence, 'sessions.png') })
    console.log('Upgrade UI screenshot: ' + evidence)
    const viewport = f.page.viewportSize()!
    for (const size of [{width:390,height:844},{width:768,height:650}]) {
      await f.page.setViewportSize(size)
      const layout = await task.evaluate(card => {
        const row = card.closest<HTMLElement>('[data-settings-row=version]')!
        const id = card.querySelector('[data-session-id] bdi')!
        const range = new Range()
        range.selectNodeContents(row.querySelector('[data-current-version]')!)
        const versionLines = range.getClientRects().length
        range.selectNodeContents(id)
        const action = [...card.querySelectorAll('button')].find(button => button.textContent === '退出会话并继续升级')!
        return { id: id.textContent, lines: range.getClientRects().length, versionLines,
          visible: action.getBoundingClientRect().bottom <= Math.min(row.getBoundingClientRect().bottom, innerHeight),
          fits: row.scrollWidth <= row.clientWidth && row.scrollHeight <= row.clientHeight }
      })
      if (size.width === 390) await f.page.screenshot({ path: join(evidence, 'narrow.png') })
      assert.deepEqual(layout, {id:'3320093d497a',lines:1,versionLines:1,visible:true,fits:true})
    }
    await f.page.setViewportSize(viewport)
    await task.getByRole('button',{name:'退出会话并继续升级',exact:true}).click()
    assert.equal(f.requests.filter(item=>item.action==='operation-terminate').length,1)
    assert.equal(f.requests.some(item=>item.action==='operation-exit'),false)
    await assertLocatorCount(f.page.locator('[data-upgrade-dialog]'), 0)
    await task.getByText('还有 1 个会话未退出',{exact:true}).waitFor()
    await assertLocatorCount(task.getByText('整理升级用例',{exact:true}), 0)
    await sessions.getByRole('listitem').filter({ hasText: '核对发布清单' }).waitFor()
    await assertLocatorCount(sessions.getByRole('listitem'), 1)
    await assertLocatorVisible(manual)
    await assertLocatorAttribute(manual, 'title', '无法核对进程身份，请在原终端退出')
    await assertLocatorVisible(sessions.getByRole('note', { name: /需手动退出，无法核对进程身份/ }))
    await assertLocatorCount(task.getByRole('button', { name: '退出会话并继续升级' }), 0)
    await f.page.screenshot({ path: join(evidence, 'protected.png') })
    f.control.runtime.operation = { ...f.control.runtime.operation!, verificationScope: 'installation', idleWait: undefined }
    await assertLocatorText(task.locator('[data-task-title]'), '正在准备安装…')
    await assertLocatorAttribute(task.getByRole('progressbar'), 'aria-valuetext', '等待退出')
    await assertLocatorCount(task.locator('[data-upgrade-sessions]'), 0)
    await assertLocatorCount(task.getByRole('button', { name: /退出/ }), 0)
    await assertLocatorInnerText(f.page.locator('[data-maintenance-overview]'), /正在准备安装…/)
    await f.page.screenshot({ path: join(evidence, 'preparing-install.png') })
    f.control.runtime.operation = { ...f.control.runtime.operation!, state: 'installing', step: 'install' }
    await f.page.locator('[data-upgrade-task]').getByText('正在安装',{exact:true}).waitFor()
    assert.equal(f.requests.find(item=>item.action==='operation-terminate')?.planId,'installation-confirmed')
    assert.equal(f.requests.find(item=>item.action==='operation-terminate')?.operationId,'visible-upgrade')
    assert.equal(f.requests.some(item=>item.action==='upgrade'),false)
    await f.page.locator('[data-maintenance-close]').click()
    assert.equal(await f.page.locator('[data-config-dialog]').isVisible(),true)
    assert.equal(JSON.parse(await source.inputValue()).instructions,'Keep this draft during upgrade')
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    await f.page.getByRole('button',{name:'保留草稿并关闭',exact:true}).click()
    await f.page.locator('[data-maintenance-overview]').getByText('正在安装',{exact:true}).waitFor()
    f.control.runtime.version='1.1.0';f.control.runtime.discovery!.installations.find(item=>item.entry===entryA)!.version='1.1.0'
    f.control.runtime.operation={...f.control.runtime.operation!,state: 'finished', result: 'completed',installationEffect:'target-verified',cleanupComplete:true,actualVersion:'1.1.0'}
    await f.page.locator('[data-maintenance-overview]').getByText('已升级至 1.1.0',{exact:true}).waitFor()
    await f.page.screenshot({ path: join(evidence, 'completed.png') })
    await f.page.getByRole('button',{name:'管理 Agent 配置',exact:true}).click()
    await f.page.locator('[data-config-tool-title]').getByText('iCode 1.1.0 配置',{exact:true}).waitFor()
    await f.page.waitForFunction(()=>document.querySelector('[data-configuration-editor] [data-common]')?.getAttribute('data-query-state')==='ready')
    assert.equal(JSON.parse(await source.inputValue()).instructions,'Keep this draft during upgrade')
    if (!await source.isVisible()) await f.page.locator('[data-configuration-editor] [data-raw] summary').click()
    await source.fill(JSON.stringify({...JSON.parse(await source.inputValue()),instructions:'Continue after upgrade'}))
    await f.page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await waitFor(()=>f.requests.filter(item=>item.action==='chrys.configuration.save').length,count=>count===1,'draft saved against upgraded installation')
    const save=f.requests.find(item=>item.action==='chrys.configuration.save')!
    assert.deepEqual(f.brokerRequests.find(item=>item.action==='configuration.operation.target')?.command,save,'target lookup and save retain the same upgraded installation and draft')
    assert.equal((save.target as {version:string}).version,'1.1.0')
    assert.equal(JSON.parse(String(save.content)).instructions,'Continue after upgrade')
    await f.page.waitForFunction(()=>document.querySelector('[data-configuration-editor] [data-category=agent]')?.getAttribute('data-draft-count')==='0')
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    await f.page.getByRole('button',{name:'关闭升级提示',exact:true}).click()
    await assertLocatorCount(f.page.locator('[data-maintenance-overview] [data-maintenance-summary]'), 0)
    await selectAgent(f.page,'pi');await assertLocatorCount(f.page.locator('[data-maintenance-overview] [data-maintenance-summary]'), 0)
    await selectAgent(f.page,'chrys');await assertLocatorCount(f.page.locator('[data-maintenance-overview] [data-maintenance-summary]'), 0)
  } finally { await f.close() }
})

caseTest('A lost upgrade reply survives page reload and resolves the original request without installing twice', { category: 'unit', reason: 'The actual adapter controller persists the submission identity before a failed reply, then resolves that same accepted operation after a browser reload.', timeout: 30_000 }, async () => {
  const f = await fixture()
  try {
    await f.page.getByRole('button',{name:'实例管理',exact:true}).click()
    await f.page.getByRole('button',{name:'检查更新',exact:true}).click()
    await f.page.locator('[data-form] button[type=submit]').click()
    f.control.dropUpgradeReply = true; f.control.taskReadFails = true
    await f.page.getByRole('button',{name:'升级并验证',exact:true}).click()
    await f.page.locator('[data-task-error]').getByText(/任务状态未取得/).waitFor()
    const original = f.requests.find(row => row.action === 'upgrade')!
    assert.equal(typeof original.requestId, 'string')
    assert.equal(await f.page.evaluate(() => JSON.parse(sessionStorage.getItem('icode.pending-upgrade-request')!).requestId), original.requestId)
    f.control.taskReadFails = false
    f.control.finishingUpgrade = true
    await f.page.reload()
    const summary = f.page.locator('[data-maintenance-overview]')
    await summary.getByText('正在同步版本信息', { exact: true }).waitFor()
    assert.doesNotMatch(await summary.innerText(), /可重试或放弃|取消升级/)
    f.control.finishingUpgrade = false
    await summary.getByText('升级失败', { exact: true }).waitFor()
    await waitFor(() => f.page.evaluate(() => sessionStorage.getItem('icode.pending-upgrade-request')), value => value === null, 'original request resolved')
    assert.equal(f.requests.filter(row => row.action === 'upgrade').length, 1)
    assert.ok(f.requests.some(row => row.action === 'operation-lookup' && row.requestId === original.requestId))
    await f.page.locator('[data-maintenance-overview]').getByRole('button',{name:'查看升级',exact:true}).click()
    await assertUpgradeDisplays(f.page, /升级失败/, 'danger', /上次升级未完成/)
    await f.page.locator('[data-upgrade-task]').getByRole('button',{name:'重试升级',exact:true}).waitFor()
  } finally { await f.close() }
})

caseTest('Unified modal preserves multiple drafts on switch and close, and prevents instance redirection', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    await f.page.getByRole('button',{name:'管理 Agent 配置',exact:true}).click()
    await f.page.locator('[data-configuration-editor] [data-title]').getByText('Code',{exact:true}).waitFor()
    const source=f.page.locator('[data-configuration-editor] [data-content]')
    await f.page.locator('[data-configuration-editor] [data-raw] summary').click()
    await source.fill(JSON.stringify({...JSON.parse(await source.inputValue()),instructions:'Retained Agent instructions'}))
    assert.equal(await f.page.locator('[data-configuration-editor] [data-category=agent]').getAttribute('data-draft-count'),'1')
    assert.equal(await f.page.locator('[data-config-entry=agent]').getAttribute('data-draft-count'),'1')
    await f.page.locator('[data-configuration-editor] [data-category=model]').click()
    await f.page.waitForFunction(()=>document.querySelector('[data-configuration-editor] [data-title]')?.textContent==='Test model')
    await f.page.getByLabel('名称',{exact:true}).fill('Retained Model name')
    assert.equal(await f.page.locator('[data-configuration-editor] [data-category=model]').getAttribute('data-draft-count'),'1')
    assert.equal(await f.page.locator('[data-config-entry=model]').getAttribute('data-draft-count'),'1')
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    assert.equal(await f.page.locator('[data-config-dialog]').isVisible(),true)
    const confirmation=f.page.getByRole('dialog',{name:'有未保存的草稿',exact:true})
    await confirmation.waitFor()
    assert.equal(await confirmation.getByRole('button').count(),3)
    await confirmation.getByRole('button',{name:'继续编辑',exact:true}).click()
    assert.equal(await f.page.getByLabel('名称',{exact:true}).inputValue(),'Retained Model name')
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    await confirmation.waitFor();await f.page.keyboard.press('Escape')
    assert.equal(await f.page.locator('[data-config-dialog]').isVisible(),true)
    assert.equal(await confirmation.count(),0)
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    await f.page.getByRole('button',{name:'保留草稿并关闭',exact:true}).click()
    await f.page.locator('[data-all]').click();await f.page.getByLabel('搜索 Agent',{exact:true}).fill('Pi');await f.page.locator('[data-results] button').filter({hasText:'Pi'}).click()
    await assertLocatorInnerText(f.page.locator('[data-object-name] [data-title]'), 'iCode 1.0.0')
    await f.page.getByText('当前实例有未保存配置，请先保存或放弃各项草稿，再切换实例。',{exact:true}).waitFor()
    await f.page.locator('[data-all]').click()
    f.control.attached = [entryA]
    f.control.runtime.discovery!.selected=entryB
    await f.page.getByRole('button',{name:'检查状态',exact:true}).click()
    await f.page.waitForFunction(()=>!(document.querySelector('[data-refresh]') as HTMLButtonElement).disabled)
    await f.page.getByRole('button',{name:'管理 Agent 配置',exact:true}).click()
    assert.equal(await f.page.locator('[data-config-header] h2').getAttribute('title'),entryA)
    await f.page.waitForFunction(()=>JSON.parse((document.querySelector('[data-configuration-editor] [data-content]') as HTMLTextAreaElement).value).instructions==='Retained Agent instructions')
    assert.equal(JSON.parse(await source.inputValue()).instructions,'Retained Agent instructions')
    await f.page.getByRole('button',{name:'保存到当前 Agent',exact:true}).click()
    await f.page.getByText('保存成功',{exact:true}).waitFor()
    assert.equal(await f.page.locator('[data-config-entry=agent]').getAttribute('data-draft-count'),'0')
    assert.equal(await f.page.locator('[data-config-entry=model]').getAttribute('data-draft-count'),'1')
    await f.page.locator('[data-configuration-editor] [data-category=model]').click()
    await f.page.waitForFunction(()=>document.querySelector('[data-configuration-editor] [data-title]')?.textContent==='Test model')
    assert.equal(await f.page.getByLabel('名称',{exact:true}).inputValue(),'Retained Model name')
    await f.page.getByRole('button',{name:'放弃修改',exact:true}).click()
    await f.page.getByText('已放弃当前修改。',{exact:true}).waitFor()
    assert.equal(await f.page.getByLabel('名称',{exact:true}).inputValue(),'Test model')
    assert.equal(await f.page.locator('[data-config-entry=model]').getAttribute('data-draft-count'),'0')
    assert.equal(await f.page.locator('[data-configuration-editor] [data-editor-draft]').isVisible(),false)
    assert.equal((f.requests.find(item=>item.action==='chrys.configuration.save')!.target as {entry:string}).entry,entryA)
    assert.deepEqual(f.brokerRequests.find(item=>item.action==='configuration.operation.target')?.command,f.requests.find(item=>item.action==='chrys.configuration.save'),'target lookup cannot redirect the retained draft to another installation')
    assert.equal(f.requests.filter(item=>item.action==='chrys.configuration.save').length,1)
    await f.page.keyboard.press('Escape');await selectAgent(f.page,'pi')
    await assertLocatorInnerText(f.page.locator('[data-object-name] [data-title]'), 'Pi 0.84.0')
  } finally { await f.close() }

})

caseTest('Closing configuration can discard every category draft without saving native files',{category:'unit',reason:'Real common editor confirms bulk discard, clears page-owned dirty markers, and remounts saved sources with no configuration write requests.',timeout:30000},async()=>{
  const f=await fixture()
  try{
    await f.page.getByRole('button',{name:'管理 Agent 配置',exact:true}).click()
    await f.page.locator('[data-configuration-editor] [data-title]').getByText('Code',{exact:true}).waitFor()
    await f.page.locator('[data-configuration-editor] [data-raw] summary').click()
    const source=f.page.locator('[data-configuration-editor] [data-content]')
    await source.fill(JSON.stringify({...JSON.parse(await source.inputValue()),instructions:'Discard this role draft'}))
    await f.page.locator('[data-configuration-editor] [data-category=model]').click()
    await f.page.getByLabel('名称',{exact:true}).fill('Discard this model draft')
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    await f.page.getByRole('dialog',{name:'有未保存的草稿',exact:true}).getByRole('button',{name:'放弃所有修改并关闭',exact:true}).click()
    assert.equal(await f.page.locator('[data-config-dialog]').isVisible(),false)
    assert.equal(await f.page.locator('body').getAttribute('data-dirty'),'false')
    assert.equal(await f.page.locator('[data-config-entry=agent]').getAttribute('data-draft-count'),'0')
    assert.equal(await f.page.locator('[data-config-entry=model]').getAttribute('data-draft-count'),'0')
    assert.equal(f.requests.some(item=>item.action==='chrys.configuration.save'),false)
    await f.page.getByRole('button',{name:'管理 Agent 配置',exact:true}).click()
    await f.page.locator('[data-configuration-editor] [data-title]').getByText('Code',{exact:true}).waitFor()
    assert.equal(JSON.parse(await source.inputValue()).instructions,'Original')
    await f.page.locator('[data-configuration-editor] [data-category=model]').click()
    await f.page.locator('[data-configuration-editor] [data-title]').getByText('Test model',{exact:true}).waitFor()
    assert.equal(await f.page.getByLabel('名称',{exact:true}).inputValue(),'Test model')
    await f.page.getByRole('button',{name:'关闭配置',exact:true}).click()
    assert.equal(await f.page.locator('[data-config-dialog]').isVisible(),false)
    assert.equal(await f.page.getByRole('dialog',{name:'有未保存的草稿',exact:true}).count(),0)
  }finally{await f.close()}
})

caseTest('Terminal preference survives refresh without launching', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    await f.page.getByLabel('工作目录',{exact:true}).fill('/test/workspace')
    assert.deepEqual(await f.page.getByLabel('终端',{exact:true}).locator('option').allTextContents(),['Terminal','Ghostty'])
    await f.page.getByLabel('终端',{exact:true}).selectOption('ghostty')
    await f.page.waitForFunction(()=>!(document.querySelector('[data-terminal]') as HTMLSelectElement).disabled)
    assert.equal(await f.page.getByLabel('终端',{exact:true}).inputValue(),'ghostty')
    await f.page.getByRole('button',{name:'检查状态',exact:true}).click()
    await f.page.waitForFunction(()=>!(document.querySelector('[data-refresh]') as HTMLButtonElement).disabled)
    assert.equal(await f.page.getByLabel('工作目录',{exact:true}).inputValue(),'/test/workspace')
    assert.equal(await f.page.getByLabel('终端',{exact:true}).inputValue(),'ghostty')
    assert.equal(f.requests.some(item=>item.action==='terminal.launch'),false)
    assert.deepEqual(f.requests.find(item=>item.action==='terminal.select'),{action:'terminal.select',terminal:'ghostty'})
    await f.page.getByRole('button',{name:'启动 iCode',exact:true}).click()
    await f.page.getByText('已请求在本机终端打开 chrys',{exact:true}).waitFor()
    assert.deepEqual(f.requests.find(item=>item.action==='terminal.launch'),{action:'terminal.launch',adapterId:'chrys',instanceId:entryA,cwd:'/test/workspace',terminal:'ghostty'})
  } finally { await f.close() }

})

caseTest('Directory picker fills the launch path without launching an Agent', { category: 'unit', reason: 'Faithful native adapter UI modules and isolated broker fixtures verify explicit actions, frozen ownership and retained lifecycle protections without touching native user files.', timeout: 60_000 }, async () => {

  const f = await fixture()
  try {
    assert.equal(await f.page.getByLabel('工作目录',{exact:true}).inputValue(),'/test')
    assert.equal(await f.page.getByRole('button',{name:'启动 iCode',exact:true}).isEnabled(),true)
    assert.equal(await f.page.locator('[data-recent-field]').isVisible(),false)
    await f.page.getByRole('button',{name:'选择工作目录',exact:true}).click()
    await f.page.waitForFunction(()=> (document.querySelector('[data-cwd]') as HTMLInputElement)?.value==='/test/chosen-project')
    assert.equal(await f.page.getByLabel('工作目录',{exact:true}).inputValue(),'/test/chosen-project')
    assert.equal(f.requests.some(item=>item.action==='terminal.launch'),false)
    assert.deepEqual(f.requests.find(item=>item.action==='terminal.choose-directory'),{action:'terminal.choose-directory',cwd:'/test'})
    assert.equal(await f.page.locator('[data-recent-field]').isVisible(),false)
    await f.page.getByLabel('工作目录',{exact:true}).fill('/test/second-project')
    await f.page.getByLabel('工作目录',{exact:true}).press('Tab')
    await f.page.getByLabel('最近目录',{exact:true}).waitFor()
    await f.page.waitForFunction(()=> (document.querySelector('[data-recent]') as HTMLSelectElement)?.value==='/test/second-project')
    await f.page.reload()
    await f.page.waitForFunction(()=> (document.querySelector('[data-cwd]') as HTMLInputElement)?.value==='/test/second-project')
    assert.deepEqual(await f.page.locator('[data-recent] option').allTextContents(),['选择最近目录…','/test/second-project','/test/chosen-project'])
    await f.page.getByLabel('最近目录',{exact:true}).selectOption('/test/chosen-project')
    await f.page.waitForFunction(()=> (document.querySelector('[data-cwd]') as HTMLInputElement)?.value==='/test/chosen-project')
    assert.equal(f.requests.some(item=>item.action==='terminal.launch'),false)
    f.control.rejectDirectory=true
    await f.page.getByLabel('最近目录',{exact:true}).selectOption('/test/second-project')
    await f.page.getByText(/^操作未完成：test project is unavailable（诊断 ID：[0-9a-f]{32}）$/,{exact:true}).waitFor()
    assert.equal(await f.page.getByLabel('工作目录',{exact:true}).inputValue(),'/test/chosen-project')
    assert.equal(f.requests.some(item=>item.action==='terminal.launch'),false)
  } finally { await f.close() }

})

caseTest('Codex maintenance updates an upgraded installation only after explicit identity-bound confirmation', { category: 'unit', reason: 'Real adapter UI and isolated broker verify upgrade reinspection, confirmation and unchanged native configuration identity.', timeout: 60_000 }, async () => {
  const f = await fixture(initial(),0,true)
  try {
    f.control.codexInspectVersion='0.155.1'
    await f.page.getByRole('button',{name:'添加 Agent',exact:true}).click()
    await f.page.locator('[data-adapter-picker]').getByRole('button',{name:'Codex',exact:true}).click()
    await f.page.getByRole('button',{name:'查找本机安装',exact:true}).click()
    await f.page.getByRole('button',{name:'cli · /test/bin/codex',exact:true}).click()
    await f.page.getByRole('button',{name:'接入此安装',exact:true}).click()
    await f.page.getByRole('button',{name:'接入 Teams',exact:true}).click()
    await selectAgent(f.page,'/test/bin/codex')
    const original={...f.control.codexInstallations[0]}
    f.control.codexInspectVersion='0.160.1'
    await f.page.getByRole('button',{name:'检查状态',exact:true}).click()
    assert.equal(f.control.codexInstallations[0].version,'0.155.1')
    assert.equal(f.requests.filter(row=>row.action==='instance.adopt').length,1)
    await f.page.getByRole('button',{name:'实例管理',exact:true}).click()
    await f.page.getByRole('button',{name:'复核当前安装',exact:true}).click()
    await f.page.getByText(/检查结果：.*0.160.1/).waitFor()
    assert.equal(f.requests.filter(row=>row.action==='instance.adopt').length,1)
    await f.page.getByRole('button',{name:'确认更新此接入',exact:true}).click()
    await f.page.getByRole('button',{name:'确认更新',exact:true}).click()
    await f.page.getByText('已更新接入记录并回读；配置文件未改动。',{exact:true}).waitFor()
    assert.deepEqual({...f.control.codexInstallations[0]},{...original,version:'0.160.1'})
    assert.equal(f.requests.filter(row=>row.action==='instance.adopt').length,2)
    f.control.codexInspectTarget='/test/bin/another-codex'
    await f.page.getByRole('button',{name:'复核当前安装',exact:true}).click()
    await f.page.getByText(/实际目标或配置目录已变化/).waitFor()
    assert.equal(await f.page.getByRole('button',{name:'确认更新此接入',exact:true}).count(),0)
    assert.equal(f.requests.filter(row=>row.action==='instance.adopt').length,2)
    assert.equal(f.control.codexInstallations[0]['target'],original.target)
    f.control.codexInspectTarget='/test/bin/codex';f.control.codexInspectRoot='/test/other-config'
    await f.page.getByRole('button',{name:'复核当前安装',exact:true}).click()
    await f.page.getByText(/配置目录 \/test\/other-config.*实际目标或配置目录已变化/).waitFor()
    assert.equal(f.requests.filter(row=>row.action==='instance.adopt').length,2)
    assert.equal(f.control.codexInstallations[0]['configRoot'],original.configRoot)
  } finally {await f.close()}
})

caseTest('A saved recent directory clears stale launch guidance even if its configuration summary fails', { category: 'unit', reason: 'The real iCode adapter keeps the acknowledged cwd while rejecting failed inventory and removing instructions for the previous directory.', timeout: 60_000 }, async () => {
  const runtime = initial(); runtime.launch = { mode: 'instructions', hostname: 'headless-device', user: 'native-user', cwd: '/test' }
  const f = await fixture(runtime)
  try {
    await f.page.getByRole('button', { name: '选择工作目录', exact: true }).click()
    await f.page.waitForFunction(() => (document.querySelector('[data-cwd]') as HTMLInputElement).value === '/test/chosen-project')
    await f.page.getByLabel('工作目录', { exact: true }).fill('/test/second-project')
    await f.page.getByLabel('工作目录', { exact: true }).press('Tab')
    await f.page.locator('[data-recent-field]').waitFor()
    await f.page.getByRole('button', { name: '启动指引', exact: true }).click()
    await f.page.locator('[data-launch-guide]').waitFor()
    await assertLocatorInnerText(f.page.locator('[data-launch-instructions]'), /second-project/)
    f.control.failInventory = true
    await f.page.getByLabel('最近目录', { exact: true }).selectOption('/test/chosen-project')
    await f.page.locator('[data-config-entry=skill][data-load-error=true]').getByText(/^test inventory failed（诊断 ID：[0-9a-f]{32}）$/).waitFor()
    assert.equal(await f.page.locator('[data-cwd]').inputValue(), '/test/chosen-project')
    assert.equal(await f.page.locator('[data-launch-guide]').isVisible(), false)
    await assertLocatorText(f.page.locator('[data-launch-instructions]'), '')
  } finally { await f.close() }
})

caseTest('Empty Model declarations stay distinct from read failure without retired host import', {
  category: 'unit', reason: 'Real manager and iCode UI bundles preserve successful empty and failed query states under the current host configuration lifecycle.', timeout: 60_000,
}, async () => {
  const f = await fixture()
  let releaseModelRead: (() => void) | undefined
  try {
    f.control.emptyModels = true
    await f.page.getByRole('button', { name: '管理 Model 配置', exact: true }).click()
    const modal = f.page.locator('[data-config-dialog]')
    await modal.locator('[data-common][data-query-state=ready]').waitFor()
    assert.equal(await modal.locator('[data-list] button').count(), 0)
    assert.equal(await modal.locator('[data-empty]').isVisible(), true)
    assert.equal(f.requests.some(item => String(item.action).startsWith('chrys.configuration.host-import')), false)
    assert.equal(await modal.getByRole('button', { name: '导入本机模型配置', exact: true }).count(), 0)

    f.control.failInventory = true
    await modal.locator('[data-tool-header] [data-reload]').click()
    await modal.locator('[data-common][data-query-state=error]').waitFor()
    await assertLocatorInnerText(modal.locator('[data-status-message]'), /test inventory failed/)

    f.control.failInventory = false
    f.control.emptyModels = false
    f.modelRead.gate = new Promise<void>(resolve => { releaseModelRead = resolve })
    await modal.locator('[data-tool-header] [data-reload]').click()
    await modal.locator('[data-list]').getByRole('button', { name: 'Test model', exact: false }).waitFor()
    assert.equal(await modal.locator('[data-empty]').isVisible(), true, 'a listed Model does not mean its details have loaded')
    releaseModelRead!()
    await modal.locator('[data-editor]').waitFor()
    assert.equal(JSON.parse(await modal.locator('[data-content]').inputValue()).id, 'test-model')
    assert.equal(await modal.locator('[data-empty]').isVisible(), false)
    assert.equal(f.requests.some(item => String(item.action).startsWith('chrys.configuration.host-import')), false)
  } finally { releaseModelRead?.(); await f.close() }
})

caseTest('Outer refresh and reopening Skill propagate fresh reads to detail inventories without a second reload', {
  category:'unit',reason:'The production manager and iCode editor read independent summary/detail caches, reproducing stale modal state after external additions and removals without personal configuration.',timeout:60000,
},async()=>{
  const f=await fixture(initial())
  try{
    f.control.cacheSkillDetails=true
    const put=(key:string,body:string)=>{f.control.skills.push({kind:'skill',key,name:key,path:'/config/skills/'+key+'/SKILL.md',skill:{key,sourceId:'/config/skills/'+key+'/SKILL.md'}});f.configDocuments.set('skill:'+key,{content:`---\nname: ${key}\ndescription: Test\n---\n${body}`,revision:key+'-'+body})}
    put('first','Before')
    await f.page.getByRole('button',{name:'检查状态',exact:true}).click()
    const card=f.page.locator('[data-config-entry=skill]'),dialog=f.page.locator('[data-config-dialog]')
    await card.click();await dialog.locator('[data-list] button').filter({hasText:'first'}).waitFor()
    await f.page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
    put('second','Added');f.control.skills=f.control.skills.filter(row=>row.key!=='first')
    await f.page.getByRole('button',{name:'检查状态',exact:true}).click()
    await card.click();await dialog.locator('[data-list] button').filter({hasText:'second'}).waitFor()
    assert.equal(await dialog.locator('[data-list] button').filter({hasText:'first'}).count(),0)
    assert.equal(f.requests.filter(row=>row.action==='chrys.configuration.list'&&row.category==='skill'&&row.readMode==='file').at(-1)?.fresh,true)
    await f.page.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})
    put('third','Natural update')
    await card.click();await dialog.locator('[data-list] button').filter({hasText:'third'}).waitFor()
    assert.equal(await dialog.locator('[data-list] button').count(),2,'reopening checks files without clicking either reload action')
    assert.equal(f.requests.some(row=>row.action==='chrys.configuration.save'),false)
  }finally{await f.close()}
})

caseTest('Slow native Skill discovery preserves declaration counts and independent configuration pages', {
  category:'unit',reason:'Production summary and modal UI hold the optional native response until file declarations and MCP/Agent/Model summaries are usable; a failed native result must retain the configuration entry.',timeout:60000,
},async()=>{
  const runtime=initial();runtime.version='0.38.0';runtime.discovery!.installations[0]!.version='0.38.0'
  const f=await fixture(runtime,0,false,false,false,true)
  try{
    await f.nativeSkillArrival
    const card=f.page.locator('[data-config-entry=skill]')
    assert.equal(await card.getAttribute('aria-busy'),'false');await assertLocatorInnerText(card, /声明 0 项/)
    for(const category of ['mcp','agent','model'])assert.equal(await f.page.locator(`[data-config-entry=${category}]`).getAttribute('aria-busy'),'false')
    f.releaseNativeSkills();await card.getByText(/原生发现未完成/).waitFor()
    assert.equal(await card.getAttribute('data-load-error'),'false');await assertLocatorInnerText(card, /声明 0 项/)
    await card.click();await f.page.locator('[data-config-dialog] [data-common][data-query-state=ready]').waitFor()
    assert.equal(await f.page.locator('[data-config-dialog] [data-empty]').isVisible(),true)
  }finally{await f.close()}
})

caseTest('Superseded unchanged iCode failure hides from maintenance and active failure does not block a newer upgrade', {
  category: 'unit', reason: 'Exercise the business settings list maintenance UI against superseded and active unchanged failures without installing native binaries.', timeout: 60_000,
}, async () => {
  const supersededRuntime = initial()
  supersededRuntime.version = '1.1.0'
  supersededRuntime.discovery!.installations[0].version = '1.1.0'
  supersededRuntime.operation = { id: 'old-failed', installationEntry: entryA, fromVersion: '0.9.0', toVersion: '1.0.0', state: 'finished', result: 'failed',
    failedStep: 'wait', installationEffect: 'unchanged', cleanupComplete: true, startedAt: '2026-10-06T00:00:00Z' }
  const superseded = await fixture(supersededRuntime)
  try {
    superseded.control.releaseVersion = '1.2.0'
    await assertLocatorCount(superseded.page.locator('[data-maintenance-overview] [data-maintenance-summary]'), 0)
    await superseded.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await assertLocatorText(superseded.page.locator('[data-maintenance-body] [data-current-version]'), '1.1.0')
    await assertLocatorHidden(superseded.page.locator('[data-maintenance-body] [data-upgrade-task]'))
    await assertLocatorText(superseded.page.locator('[data-maintenance-body] [data-settings-fold=records]'), /0\.9\.0 → 1\.0\.0 · 未完成/)
    await superseded.page.getByRole('button', { name: '检查更新', exact: true }).click()
    await superseded.page.getByRole('button', { name: '升级到 1.2.0', exact: true }).waitFor()
  } finally { await superseded.close() }

  const activeRuntime = initial()
  activeRuntime.operation = { id: 'unfinished', installationEntry: entryA, fromVersion: '1.0.0', toVersion: '1.1.0', state: 'finished', result: 'failed',
    failedStep: 'download', installationEffect: 'unchanged', cleanupComplete: true, startedAt: '2026-10-06T00:00:00Z' }
  const f = await fixture(activeRuntime)
  try {
    f.control.releaseVersion = '1.2.0'
    const starts = () => f.requests.filter(item => item.action === 'upgrade')
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    const task = f.page.locator('[data-maintenance-body] [data-upgrade-task]')
    await assertLocatorText(task, /安装包下载中断/)
    await assertLocatorEnabled(task.getByRole('button', { name: '重试升级', exact: true }))
    await assertLocatorCount(task.getByRole('button', { name: '放弃任务' }), 0)
    await assertLocatorCount(task.getByText(/当前步骤未完成|升级过程发生异常/), 0)
    await f.page.getByRole('button', { name: '检查更新', exact: true }).click()
    await f.page.getByRole('button', { name: '升级到 1.2.0', exact: true }).click()
    await assertLocatorInnerText(f.page.getByRole('dialog').filter({ hasText: '确认升级 iCode' }).first(), /1\.2\.0/)
    await f.page.getByRole('button', { name: '升级并验证', exact: true }).click()
    await waitFor(() => starts().length, count => count > 0, 'new upgrade')
    assert.deepEqual(starts().map(item => [item.expectedEntry, item.version, item.retryOf]), [[entryA, '1.2.0', undefined]])
    assert.equal(f.requests.some(item => item.action === 'operation-abandon' || item.action === 'confirm-operation'), false)
  } finally { await f.close() }
})

caseTest('A terminal cancellation reply refreshes the version and releases the upgrade controls', {
  category: 'unit', reason: 'The controlled adapter replies with the completed cancellation before the next poll. The task must settle without a manual status refresh.', timeout: 30_000,
}, async () => {
  const runtime = initial()
  runtime.operation = {
    id: 'cancel', state: 'preparing', step: 'wait', installationEntry: entryA, installationEffect: 'unchanged',
    fromVersion: '1.0.0', toVersion: '1.1.0', startedAt: new Date().toISOString(),
  }
  const f = await fixture(runtime)
  try {
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    const task = f.page.locator('[data-upgrade-task]')
    await task.getByRole('button', { name: '取消升级', exact: true }).click()
    await assertLocatorText(task.locator('[data-task-title]'), '升级已取消')
    await assertLocatorEnabled(task.getByRole('button', { name: '重试升级', exact: true }))
    await assertLocatorCount(task.getByRole('button', { name: '放弃任务', exact: true }), 0)
    await assertLocatorCount(task.getByRole('button', { name: '取消升级', exact: true }), 0)
    await assertLocatorText(f.page.locator('[data-current-version]:visible'), /1\.0\.0/)
    assert.deepEqual(f.requests.filter(row => ['operation-cancel', 'operation-exit', 'operation-terminate', 'upgrade'].includes(String(row.action))).map(row => row.action), ['operation-cancel'])
  } finally { await f.close() }
})

for (const selected of [entryA, undefined]) caseTest('Maintenance upgrades and retries the viewed iCode instance without changing the default ' + (selected ?? 'none'), {
  category: 'unit', reason: 'Two attached installations have different versions and independent update results. Only the viewed instance may receive maintenance requests.', timeout: 30_000,
}, async () => {
  const runtime = initial()
  runtime.discovery!.selected = selected
  runtime.discovery!.installations[0].version = '1.1.0'
  runtime.installed = runtime.versionKnown = Boolean(selected)
  runtime.version = selected ? '1.1.0' : undefined
  runtime.maintenanceByEntry = { [entryA]: { state: 'idle', checkedAt: '2026-01-01T00:00:00Z' } }
  const f = await fixture(runtime)
  try {
    f.control.attached = [entryA, entryB]
    await f.page.locator('[data-refresh]').click()
    await f.page.locator('[data-instance-rail] [data-rail-item]').filter({ hasText: 'chrys-b' }).click()
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    await f.page.getByRole('button', { name: '检查更新', exact: true }).click()
    await f.page.getByRole('button', { name: '升级到 1.1.0', exact: true }).click()
    const dialog = f.page.getByRole('dialog').filter({ hasText: '确认升级 iCode' }).first()
    await assertLocatorInnerText(dialog, /1\.0\.0 → 1\.1\.0.*chrys-b/)
    await dialog.getByRole('button', { name: '升级并验证', exact: true }).click()
    await f.page.getByRole('button', { name: '重试升级', exact: true }).click()
    const starts = () => f.requests.filter(item => item.action === 'upgrade')
    await waitFor(starts, value => value.length === 2, 'retry on the viewed installation')
    assert.deepEqual(starts().map(item => [item.expectedEntry, item.retryOf]), [[entryB, undefined], [entryB, 'fixture-install']])
    assert.equal(f.requests.some(item => ['select', 'locate', 'work.default.set'].includes(String(item.action))), false)
    assert.equal(f.control.runtime.discovery!.selected, selected)
  } finally { await f.close() }
})

for (const action of ['恢复安装', '重新安装', '放弃任务']) caseTest('Non-default iCode maintenance keeps the original task for ' + action, {
  category: 'unit', reason: 'A maintenance dialog for a non-default instance must send its own task without selecting another default.', timeout: 30_000,
}, async () => {
  const runtime = initial()
  runtime.operation = { id: 'review-b', installationEntry: entryB, state: 'installing', installationEffect: 'unverified', toVersion: '1.1.0', startedAt: new Date().toISOString(),
    verificationScope: action === '重新安装' ? undefined : 'installation',
    recoveryTarget: { entry: entryB, dataOperationId: 'review-b', identity: { directory: 'original', launcher: null } } }
  const f = await fixture(runtime)
  try {
    f.control.attached = [entryA, entryB]
    await f.page.locator('[data-refresh]').click()
    await f.page.locator('[data-instance-rail] [data-rail-item]').filter({ hasText: 'chrys-b' }).click()
    await f.page.getByRole('button', { name: '实例管理', exact: true }).click()
    const card = f.page.locator('[data-maintenance-dialog] [data-upgrade-task]:visible')
    await card.getByRole('button', { name: action, exact: true }).click()
    if (action === '放弃任务') {
      await f.page.getByRole('dialog').filter({ hasText: '放弃这次升级？' }).last().getByRole('button', { name: action, exact: true }).click()
      await card.getByRole('button', { name: '检查当前安装', exact: true }).click()
      await waitFor(() => f.requests.some(item => item.action === 'operation-reconcile'), Boolean, 'check B')
      assert.deepEqual(f.requests.filter(item => ['operation-abandon', 'operation-reconcile'].includes(String(item.action))).map(item => item.operationId), ['review-b', 'review-b'])
    } else {
      await f.page.getByRole('button', { name: '确认' + action, exact: true }).click()
      const request = await waitFor(() => f.requests.find(item => item.action === 'upgrade'), Boolean, 'recover B')
      assert.deepEqual([request?.expectedEntry, request?.recoveryOf, request?.acknowledged], [entryB, 'review-b', true])
    }
    assert.equal(f.requests.some(item => ['select', 'locate', 'work.default.set'].includes(String(item.action))), false)
    assert.equal(f.control.runtime.discovery!.selected, entryA)
  } finally { await f.close() }
})

caseTest('Peer multi-instance iCode browsing is read-only, disambiguates duplicate names by path, and shows shared config tooltip', {
  category: 'unit',
  reason: 'Verifies that multiple attached iCode instances render as peer entries in the left rail with path disambiguation, clicking between them triggers zero select/locate/work.default.set writes, and shared configRoot displays an info icon with tooltip.',
  timeout: 60_000,
}, async () => {
  const f = await fixture()
  try {
    f.control.attached = [entryA, entryB]
    await f.page.locator('[data-refresh]').click()
    await f.page.waitForFunction(() => !(document.querySelector('[data-refresh]') as HTMLButtonElement).disabled)
    const railItems = f.page.locator('[data-instance-rail] [data-rail-item]')
    const icodeButtons = railItems.filter({ hasText: 'iCode' })
    await assertLocatorCount(icodeButtons, 2)
    await assertLocatorText(icodeButtons.nth(0), /chrys-a/)
    await assertLocatorText(icodeButtons.nth(1), /chrys-b/)
    const info = f.page.locator('[data-config-shared-info]')
    await assertLocatorVisible(info)
    assert.match(String(await info.getAttribute('title')), /与以下实例共享配置目录/)
    assert.match(String(await info.getAttribute('title')), /chrys-b/)
    const writesBefore = f.requests.filter(item => ['select', 'locate', 'work.default.set', 'attachment.add'].includes(String(item.action))).length
    await icodeButtons.nth(1).click()
    await assertLocatorText(f.page.locator('[data-summary]'), /chrys-b/)
    await icodeButtons.nth(0).click()
    await assertLocatorText(f.page.locator('[data-summary]'), /chrys-a/)
    const writesAfter = f.requests.filter(item => ['select', 'locate', 'work.default.set', 'attachment.add'].includes(String(item.action))).length
    assert.equal(writesAfter, writesBefore, 'switching between peer iCode instances in the left rail is strictly read-only')
  } finally { await f.close() }
})
