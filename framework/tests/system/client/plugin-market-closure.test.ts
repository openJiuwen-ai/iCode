// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installClientPlatformFixture, currentClientPlatformApis } from '../../../../engineering/testing/client-platform-fixture.js'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { launchTestBrowser, openAntdSelectDropdown } from '../../../../engineering/testing/browser.js'
import { runServer } from 'verdaccio'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { packAccountAccess } from '../../../../business/foundation/account-access/src/client/pack.js'
import { packAccountService } from '../../../../business/foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../../business/foundation/team-groups/src/service/pack.js'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { configureGroupAdministrators, testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { closeTestServer as closeServer, reserveLoopbackPort as reservePort } from '../../../../engineering/testing/http-server.js'

const run = promisify(execFile)

flowTest('real Service, Registry, Core and browser complete an independent npm plugin market lifecycle', { category: 'business', timeout: 120_000 }, async (flow, test) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-plugin-market-browser-')))
  const evidence = process.env.ICODE_PLUGIN_MARKET_EVIDENCE_DIR
  if (evidence) await mkdir(evidence, { recursive: true })
  const cleanup: Array<() => Promise<unknown> | unknown> = []
  test.after(async () => { try { for (const close of cleanup.reverse()) await close() } finally { await rm(root, { recursive: true, force: true }) } })
  const controlReservation = await reservePort()
  cleanup.push(() => controlReservation.release())
  const registryReservation = await reservePort()
  cleanup.push(() => registryReservation.release())
  const controlPort = controlReservation.port, registryPort = registryReservation.port
  const registryUrl = `http://127.0.0.1:${registryPort}/`
  const managementToken = 'market-business-management', callToken = 'market-business-call'
  const localCredential = randomBytes(32).toString('base64url')
  const priorCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = localCredential
  cleanup.push(() => { if (priorCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = priorCredential })

  await resetPluginStores()
  const business = await createBusinessHost({ dataDir: join(root, 'service'), token: managementToken, callToken,
    authorizerComponentId: 'account-access-server', controlUrl: `http://127.0.0.1:${controlPort}`, pg: testPgOptions() })
  const businessCleanupIndex = cleanup.push(() => business.close()) - 1
  await controlReservation.release()
  const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, port: controlPort, dataFile: join(root, 'control.json'), releaseDir: join(root, 'releases'),
    businessUrl: business.url, businessToken: managementToken,
    npmRegistry: { registry: registryUrl, cache: join(root, 'npm-cache'), noProxy: '127.0.0.1' } })
  cleanup.splice(businessCleanupIndex, 0, () => control.close())
  const registry = await runServer({
    self_path: join(root, 'verdaccio.yaml'), storage: join(root, 'registry-storage'), secret: randomBytes(16).toString('hex'),
    auth: {}, uplinks: {}, web: { enable: false }, server: { keepAliveTimeout: 300 }, teams_trusted_github_ids: ['990000001', '990000002'], packages: { '@*/*': { access: '$all', publish: '$all', unpublish: [] } },
    teams_promotion_github_ids: ['900000001'],
    plugins: resolve('engineering/release/registry/plugins'), middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } },
    teams_control_url: control.url, log: { type: 'stdout', format: 'json', level: 'error' },
  })
  await registryReservation.release()
  registry.listen(registryPort, '127.0.0.1')
  await once(registry, 'listening')
  cleanup.push(async () => { await closeServer(registry) })

  const applyService = async (componentId: string, file: string) => {
    const bytes = await readFile(file)
    const release = { componentId, version: JSON.parse(bytes.toString()).version, type: 'feature', artifact: 'artifact.json', hostApi: JSON.parse(bytes.toString()).hostApi,
      publisher: 'isolated-test', sha256: sha256(bytes), ...(componentId === 'team-groups-server' ? { dependencies: JSON.parse(bytes.toString('utf8')).dependencies } : {}) }
    const response = await fetch(`${business.url}/components/apply`, { method: 'POST', headers: { authorization: `Bearer ${managementToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
    if (!response.ok) throw new Error(`Service ${componentId} apply failed: ${response.status} ${await response.text()}`)
  }
  const accountService = join(root, 'account-service.json'), groupService = join(root, 'group-service.json')
  await packAccountService(declaredVersions.components['account-access-server'], accountService); await applyService('account-access-server', accountService)
  await packTeamGroupsService(declaredVersions.components['team-groups-server'], groupService); await applyService('team-groups-server', groupService)
  const serviceAccount = async (action: 'register' | 'login', username: string) => {
    const response = await fetch(`${business.url}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: { action, username, password: 'market-password' } }) })
    if (!response.ok) throw new Error(`Service ${action} ${username}: ${response.status} ${await response.text()}`)
    return response.json() as Promise<Session>
  }
  const ordinary = await serviceAccount('register', 'marketordinary')
  const member = await serviceAccount('register', 'marketmember')
  const outsider = await serviceAccount('register', 'marketoutsider')

  const controlPost = async <T>(path: string, input: unknown, token?: string): Promise<T> => {
    const response = await fetch(`${control.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(input) })
    if (!response.ok) throw new Error(`Control ${path}: ${response.status} ${await response.text()}`)
    return response.json() as Promise<T>
  }
  const admin = await controlPost<Session>('/api/admin/bootstrap', { username: 'market-admin', password: 'market-admin-password' })
  const node = await controlPost<NodeRegistration>('/api/nodes/register', { hostname: 'market-browser', platform: process.platform }, admin.accessToken)
  const clientArtifact = await packAccountAccess(declaredVersions.components['account-access'], join(root, 'account-client.json'))
  clientArtifact.manifest.sourceKind = 'teams'
  const accountDir = join(root, 'account-client')
  await mkdir(accountDir)
  await writeFile(join(accountDir, 'manifest.json'), JSON.stringify(clientArtifact.manifest))
  for (const [name, source] of Object.entries(clientArtifact.files)) await writeFile(join(accountDir, name), source)
  const records: TelemetryRecord[] = []
  await installClientPlatformFixture(join(root, 'client'), {}, currentClientPlatformApis)
  const core = await startCore({ port: 0, credential: localCredential, dataDir: join(root, 'client'), controlUrl: control.url,
    nodeId: node.nodeId, nodeCredential: node.credential, businessUrl: business.url, initialBundles: [{ manifest: clientArtifact.manifest, artifactPath: accountDir }],
    recordTelemetry: record => records.push(record) })
  cleanup.push(() => core.close())
  const coreUrl = `http://127.0.0.1:${core.port}`
  const coreCall = async <T>(input: unknown): Promise<T> => {
    const response = await fetch(`${coreUrl}/api/bundles/account-access/call`, { method: 'POST', headers: { authorization: `Bearer ${localCredential}`, 'content-type': 'application/json' }, body: JSON.stringify(input) })
    if (!response.ok) throw new Error(`account call: ${response.status} ${await response.text()}`)
    return (await response.json() as { result: T }).result
  }
  const created = await coreCall<{ account: { userId: string } }>({ action: 'register', username: 'marketowner', password: 'market-password' })
  await coreCall({ action: 'claim-device' })
  const ownerId = created.account.userId
  const packageName = `@teams-user-${ownerId}/market-probe`
  await configureGroupAdministrators(business.url, managementToken, [ownerId])
  const team = await coreCall<{ id: string }>({ action: 'invoke', componentId: 'team-groups-server', input: { action: 'create', name: 'Market group' } })
  const groupId = team.id
  await coreCall({ action: 'invoke', componentId: 'team-groups-server', input: { action: 'add-member', groupId, userId: member.userId } })
  await coreCall({ action: 'login', username: 'marketowner', password: 'market-password' })
  await coreCall({ action: 'profile-confirm', displayName: 'marketowner' })

  const gateway = startUiServer(0, coreUrl, { dataDir: join(root, 'client'), nodeId: node.nodeId, daemonUrl: coreUrl })
  await once(gateway, 'listening')
  cleanup.push(async () => { gateway.emit('icode-drain'); await closeServer(gateway); await gateway.closeTrace() })
  const gatewayAddress = gateway.address()
  if (!gatewayAddress || typeof gatewayAddress === 'string') throw new Error('Gateway did not listen')
  const uiUrl = `http://127.0.0.1:${gatewayAddress.port}`
  const browser = await launchTestBrowser()
  cleanup.push(() => browser.close())
  const page = await browser.newPage()
  await page.goto(`${uiUrl}/#account`)
  await page.locator('[data-account-status]').waitFor()
  await page.locator('[data-account-nickname]', { hasText: 'marketowner' }).waitFor()
  const owner = await serviceAccount('login', 'marketowner')
  const authorize = async (token: string, name: string, packageBytes: number) => fetch(`${control.url}/api/plugin-market/registry-authorize`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ name, action: 'publish', packageBytes }),
  })
  await flow.precondition('real Control HTTP authorization enforces ordinary 50 MiB and group owner 200 MiB boundaries', async (check: Assertions) => {
    const ordinaryName = `@teams-user-${ordinary.userId}/ordinary-probe`
    const groupName = `@teams-group-${groupId}/group-probe`
    check.equal((await authorize(ordinary.accessToken, ordinaryName, 50 * 1024 * 1024)).status, 200)
    check.equal((await authorize(ordinary.accessToken, ordinaryName, 50 * 1024 * 1024 + 1)).status, 403)
    check.equal((await authorize(owner.accessToken, groupName, 200 * 1024 * 1024)).status, 200)
    check.equal((await authorize(owner.accessToken, groupName, 200 * 1024 * 1024 + 1)).status, 403)
  })

  const sourceDir = join(root, 'independent-plugin')
  await mkdir(join(sourceDir, 'src'), { recursive: true })
  await writeFile(join(sourceDir, 'build.mjs'), `import { mkdir, readFile, writeFile } from 'node:fs/promises'; const pkg=JSON.parse(await readFile('package.json','utf8')); await mkdir('dist',{recursive:true}); await writeFile('dist/manifest.json',JSON.stringify({id:'market-probe',version:pkg.version,hostApi:'6',sourceKind:'third-party',business:'business.js',contract:'contract.js',ui:'ui.js',uiApi:'2',pluginScope:{layer:'business',id:'market-probe'},contributions:[{id:'market-probe-page',slot:'page',title:'Market probe'}]})); for(const name of ['business.js','contract.js','ui.js']) await writeFile('dist/'+name,(await readFile('src/'+name,'utf8')).replaceAll('__VERSION__',pkg.version));`)
  await writeFile(join(sourceDir, 'src/business.js'), `export const version='__VERSION__'; export default function(ctx){ctx.provide('market-probe',{version,health:()=>true,call:async()=>({version})})}`)
  await writeFile(join(sourceDir, 'src/contract.js'), `export const version='__VERSION__'`)
  await writeFile(join(sourceDir, 'src/ui.js'), `export const version='__VERSION__'; export const uiApi='2'; export default function(ctx,config){const off=config.register({id:'market-probe-page',slot:'page',title:'Market probe'});ctx.on('dispose',off)} export function mount(container){container.textContent='Independent market probe '+version}`)
  const pack = async (version: string) => {
    await writeFile(join(sourceDir, 'package.json'), JSON.stringify({ name: packageName, version, license: 'MIT', type: 'module', files: ['dist'],
      icodeTeams: { manifest: 'dist/manifest.json' }, scripts: { build: 'node build.mjs' } }))
    await run('npm', ['run', 'build'], { cwd: sourceDir, timeout: 30_000 })
    await run('npm', ['pack', '--json'], { cwd: sourceDir, timeout: 30_000 })
    const filename = (await readdir(sourceDir)).find(entry => entry.endsWith(`-${version}.tgz`))
    if (!filename) throw new Error(`npm pack did not create a tarball for ${version}`)
    return join(sourceDir, filename)
  }
  const v1 = await pack('1.0.0')
  const applied = flow.operation({ name: 'plugin.apply', componentId: 'market-probe', terminal: 'ok',
    operationId: () => records.find(record => record.kind === 'span' && record.name === 'plugin.apply' && record.componentId === 'market-probe' && record.version === '1.0.0')?.operationId,
    read: () => records, checkpoints: { installed: { event: 'operation.completed', attributes: { name: 'plugin.apply' } } } })
  await applied.checkpoint('installed', async (check: Assertions) => {
    await page.goto(`${uiUrl}/#extensions?tab=publish`)
    const publishPanel = page.locator('.plugin-market .panel:not([hidden])').first()
    await publishPanel.locator('input[type="file"][accept*=".tgz"]').setInputFiles(v1)
    await publishPanel.locator('.ui-file-picker + button').click()
    await page.locator('.plugin-market [role="status"]', { hasText: `${packageName}@1.0.0` }).waitFor()
    await publishPanel.locator('.ant-radio-wrapper:has(input[value="group"])').click()
    const groupDropdown = await openAntdSelectDropdown(page, publishPanel.locator('.ant-select'))
    await groupDropdown.locator('.ant-select-item-option', { hasText: 'Market group' }).last().click()
    await publishPanel.locator('button.ant-btn-primary').click()
    const cardFor = (name: string) => page.locator('.plugin-market .resource-card').filter({ has: page.getByRole('heading', { name, exact: true, level: 3 }) })
    await cardFor(packageName).waitFor()
    check.equal(await page.locator('.plugin-market [role="alert"]').count(), 0)
    const metadataUrl = new URL(packageName.replace('/', '%2f'), registryUrl)
    check.equal((await fetch(metadataUrl, { headers: { authorization: `Bearer ${member.accessToken}` } })).status, 200)
    check.equal((await fetch(metadataUrl, { headers: { authorization: `Bearer ${outsider.accessToken}` } })).status, 403)
    await page.goto(`${uiUrl}/#extensions`)
    const marketCard = cardFor(packageName)
    await marketCard.waitFor()
    await marketCard.locator('button').first().click()
    await marketCard.locator('.ui-pill[data-tone="info"]', { hasText: '已订阅' }).waitFor()
    await page.goto(`${uiUrl}/#extensions?tab=mine`)
    const subscribedCard = cardFor(packageName)
    await subscribedCard.waitFor()
    check.equal(await subscribedCard.count(), 1)
    check.equal(await subscribedCard.locator('.ui-pill[data-tone="info"]', { hasText: '已订阅' }).count(), 1)
    check.equal(await subscribedCard.locator('.ui-pill[data-tone="ok"]', { hasText: '已安装' }).count(), 0, 'subscribed extensions remain uninstalled until explicitly installed')
    check.equal(await subscribedCard.locator('a[href="#bundle-market-probe"]').count(), 0, 'subscribed extensions expose no local launch link until installed')
    await page.goto(`${uiUrl}/#extensions`)
    await cardFor(packageName).waitFor()
    await cardFor(packageName).locator('button').nth(1).click()
    const installPanel = page.locator('.plugin-market .panel:not([hidden])').filter({ has: page.getByRole('heading', { name: packageName, exact: true, level: 2 }) })
    await installPanel.waitFor()
    await installPanel.locator('button.ant-btn-primary').click()
    await page.locator('.plugin-market [role="status"]', { hasText: '1.0.0' }).waitFor()
    await page.goto(`${uiUrl}/#extension/market-probe/market-probe-page`)
    await page.getByText('Independent market probe 1.0.0').waitFor()
    check.equal(await page.getByText('Independent market probe 1.0.0').count(), 1)
    if (evidence) await page.screenshot({ path: join(evidence, 'market-probe-v1.png'), fullPage: true })
    const cli = async (args: string[]) => {
      const { stdout } = await run(process.execPath, ['--import', 'tsx', 'framework/client/cli/src/index.ts', ...args], {
        cwd: resolve('.'), timeout: 90_000, env: { ...process.env, ICODE_CORE_URL: coreUrl, ICODE_LOCAL_CREDENTIAL: localCredential },
      })
      return stdout
    }
    const listed = await cli(['plugin-list'])
    check.equal(listed.includes(registryUrl) && listed.includes(packageName), true)
    const v2 = await pack('1.0.1')
    check.equal((await cli(['plugin-publish', v2, '--registry', registryUrl])).includes('1.0.1'), true)
    check.equal((await cli(['plugin-register', packageName, '1.0.1', '--audience', 'group', '--group-id', groupId])).includes(packageName), true)
    await page.goto(`${uiUrl}/#extensions`)
    await cardFor(packageName).waitFor()
    await cardFor(packageName).locator('button').nth(1).click()
    await installPanel.waitFor()
    await installPanel.locator('button.ant-btn-primary').click()
    await page.locator('.plugin-market [role="status"]', { hasText: '1.0.1' }).waitFor()
    await page.goto(`${uiUrl}/#extension/market-probe/market-probe-page`)
    await page.getByText('Independent market probe 1.0.1').waitFor()
    check.equal(await page.locator('.framework-attentions .ant-alert-actions button').count(), 0, 'completed account and market forms must not leave global dirty state')
    if (evidence) await page.screenshot({ path: join(evidence, 'market-probe-v2.png'), fullPage: true })
    await page.goto(`${uiUrl}/#extensions?tab=publish`)
    const publishedCard = cardFor(packageName)
    await publishedCard.waitFor()
    await publishedCard.locator('button.ant-btn-dangerous').click()
    await publishedCard.waitFor({ state: 'detached' })
    await page.locator('.plugin-market [role="status"]').waitFor()
    check.equal(await page.locator('.plugin-market [role="alert"]').count(), 0)
    check.equal((await fetch(metadataUrl, { headers: { authorization: `Bearer ${member.accessToken}` } })).status, 403)
    await page.goto(`${uiUrl}/#extension/market-probe/market-probe-page`)
    await page.getByText('Independent market probe 1.0.1').waitFor()
    check.equal(await page.getByText('Independent market probe 1.0.1').count(), 1)
    if (evidence) await page.screenshot({ path: join(evidence, 'market-probe-withdrawn-local.png'), fullPage: true })
  })
})
