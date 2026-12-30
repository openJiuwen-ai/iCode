// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { launchTestBrowser } from '../../../../engineering/testing/browser.js'
import { currentClientPlatformApis, installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { flowTest, type Assertions, type Flow } from '../../../../engineering/testing/flow-test.js'
import { resetPluginStores, testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { createTeamsServer } from '../../../../console/src/server.js'
import { packAccountAccess } from '../../../../business/foundation/account-access/src/client/pack.js'
import { packAccountService } from '../../../../business/foundation/account-access/src/service/pack.js'
import { packTeamGroupsService } from '../../../../business/foundation/team-groups/src/service/pack.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { ComponentState } from '../../../shared/component-contracts/component-state.js'
import { createBusinessHost } from '../../../service/business-host/src/runtime/server.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { startUiServer } from '../../../client/gateway/src/server.js'
import { closeTestServer as closeServer, reserveLoopbackPort as reservePort } from '../../../../engineering/testing/http-server.js'

const run = promisify(execFile)
const cliEntry = resolve('framework/client/cli/src/index.ts')

async function writeLocalProbePlugin(dir: string, options: { version: string; build: string }) {
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({
    id: 'local-probe',
    version: options.version,
    hostApi: '6',
    sourceKind: 'third-party',
    activation: 'eager',
    business: 'business.js',
    contract: 'contract.js',
    ui: 'ui.js',
    uiApi: '2',
    pluginScope: { layer: 'business', id: 'local-probe' },
    contributions: [{ id: 'local-probe-page', slot: 'page', title: 'Local probe' }],
  }))
  await writeFile(
    join(dir, 'business.js'),
    `export const version = ${JSON.stringify(options.version)};\n`
      + `export default function(ctx) { ctx.provide('local-probe', { version, health: () => true, call: async input => ({ build: ${JSON.stringify(options.build)}, version, input }) }) }\n`,
  )
  await writeFile(join(dir, 'contract.js'), `export const version = ${JSON.stringify(options.version)};\n`)
  await writeFile(
    join(dir, 'ui.js'),
    `export const version = ${JSON.stringify(options.version)};\n`
      + `export const uiApi = '2';\n`
      + `export default function(ctx, config) { const off = config.register({ id: 'local-probe-page', slot: 'page', title: 'Local probe' }); ctx.on('dispose', off) }\n`
      + `export function mount(container) { container.textContent = ${JSON.stringify(`Local native probe ${options.build} `)} + version }\n`,
  )
}

async function observeCoreOperation<T>(
  flow: Flow,
  records: TelemetryRecord[],
  expected: { name: string; componentId: string; event?: string },
  body: (check: Assertions) => Promise<T>,
): Promise<T> {
  const start = records.length
  const slice = () => records.slice(start)
  const operation = flow.operation({
    name: expected.name,
    componentId: expected.componentId,
    terminal: 'ok',
    read: slice,
    operationId: () => slice().find(record => record.kind === 'span' && record.name === expected.name && record.componentId === expected.componentId)?.operationId,
    checkpoints: {
      result: {
        event: expected.event ?? 'operation.completed',
        attributes: expected.event ? {} : { name: expected.name },
      },
    },
  })
  return await operation.checkpoint('result', body)
}

interface LocalPluginEntry {
  id: string
  version: string
  enabled: boolean
  previousVersion?: string
  local: { path: string }
  component?: ComponentState
}

flowTest('real Control, Business Host, Core, Gateway, CLI and browser complete a local third-party native plugin lifecycle', { category: 'business', timeout: 120_000 }, async (flow, test) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'icode-local-plugin-closure-')))
  const cleanup: Array<() => Promise<unknown> | unknown> = []
  test.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const controlReservation = await reservePort()
  cleanup.push(() => controlReservation.release())
  const controlPort = controlReservation.port
  const managementToken = 'local-plugin-business-management'
  const callToken = 'local-plugin-business-call'
  const localCredential = randomBytes(32).toString('base64url')
  const priorCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_LOCAL_CREDENTIAL = localCredential
  cleanup.push(() => {
    if (priorCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL
    else process.env.ICODE_LOCAL_CREDENTIAL = priorCredential
  })

  await resetPluginStores()
  const business = await createBusinessHost({
    dataDir: join(root, 'service'),
    token: managementToken,
    callToken,
    authorizerComponentId: 'account-access-server',
    controlUrl: `http://127.0.0.1:${controlPort}`,
    pg: testPgOptions(),
  })
  const businessCleanupIndex = cleanup.push(() => business.close()) - 1

  await controlReservation.release()
  const control = await createTeamsServer({
    environmentPlugins: { defaults: [], disabled: [], config: {} },
    port: controlPort,
    dataFile: join(root, 'control.json'),
    releaseDir: join(root, 'releases'),
    businessUrl: business.url,
    businessToken: managementToken,
  })
  cleanup.splice(businessCleanupIndex, 0, () => control.close())

  const applyService = async (componentId: string, file: string) => {
    const bytes = await readFile(file)
    const parsed = JSON.parse(bytes.toString('utf8')) as { version: string; hostApi: string; dependencies?: string[] }
    const release = {
      componentId,
      version: parsed.version,
      type: 'feature',
      artifact: 'artifact.json',
      hostApi: parsed.hostApi,
      publisher: 'isolated-test',
      sha256: sha256(bytes),
      ...(componentId === 'team-groups-server' && parsed.dependencies ? { dependencies: parsed.dependencies } : {}),
    }
    const response = await fetch(`${business.url}/components/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${managementToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ release, artifact: bytes.toString('base64') }),
    })
    if (!response.ok) throw new Error(`Service ${componentId} apply failed: ${response.status} ${await response.text()}`)
  }

  const accountService = join(root, 'account-service.json')
  const groupService = join(root, 'group-service.json')
  await packAccountService(declaredVersions.components['account-access-server'], accountService)
  await applyService('account-access-server', accountService)
  await packTeamGroupsService(declaredVersions.components['team-groups-server'], groupService)
  await applyService('team-groups-server', groupService)

  const controlPost = async <T>(path: string, input: unknown, token?: string): Promise<T> => {
    const response = await fetch(`${control.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(input),
    })
    if (!response.ok) throw new Error(`Control ${path}: ${response.status} ${await response.text()}`)
    return response.json() as Promise<T>
  }

  const admin = await controlPost<Session>('/api/admin/bootstrap', { username: 'local-admin', password: 'local-admin-password' })
  const node = await controlPost<NodeRegistration>('/api/nodes/register', { hostname: 'local-plugin-browser', platform: process.platform }, admin.accessToken)

  const clientArtifact = await packAccountAccess(declaredVersions.components['account-access'], join(root, 'account-client.json'))
  clientArtifact.manifest.sourceKind = 'teams'
  const accountDir = join(root, 'account-client')
  await mkdir(accountDir)
  await writeFile(join(accountDir, 'manifest.json'), JSON.stringify(clientArtifact.manifest))
  for (const [name, source] of Object.entries(clientArtifact.files)) await writeFile(join(accountDir, name), source)

  const clientDataDir = join(root, 'client')
  await installClientPlatformFixture(clientDataDir, {}, currentClientPlatformApis)

  const records: TelemetryRecord[] = []
  let activeCore: Awaited<ReturnType<typeof startCore>> | undefined
  let activeGateway: ReturnType<typeof startUiServer> | undefined

  const stopGateway = async () => {
    const gateway = activeGateway
    if (!gateway) return
    activeGateway = undefined
    gateway.emit('icode-drain')
    await closeServer(gateway)
    await gateway.closeTrace()
  }
  const stopCore = async () => {
    const core = activeCore
    if (!core) return
    activeCore = undefined
    await core.close()
  }
  cleanup.push(stopCore)
  cleanup.push(stopGateway)

  const bootCoreAndGateway = async (withInitialBundles: boolean) => {
    const core = await startCore({
      port: 0,
      credential: localCredential,
      dataDir: clientDataDir,
      controlUrl: control.url,
      nodeId: node.nodeId,
      nodeCredential: node.credential,
      businessUrl: business.url,
      ...(withInitialBundles ? { initialBundles: [{ manifest: clientArtifact.manifest, artifactPath: accountDir }] } : {}),
      recordTelemetry: record => records.push(record),
    })
    activeCore = core
    const coreUrl = `http://127.0.0.1:${core.port}`
    const gateway = startUiServer(0, coreUrl, { dataDir: clientDataDir, nodeId: node.nodeId, daemonUrl: coreUrl })
    activeGateway = gateway
    await once(gateway, 'listening')
    const gatewayAddress = gateway.address()
    if (!gatewayAddress || typeof gatewayAddress === 'string') throw new Error('Gateway did not listen')
    return { coreUrl, uiUrl: `http://127.0.0.1:${gatewayAddress.port}` }
  }

  let { coreUrl, uiUrl } = await bootCoreAndGateway(true)

  const coreCall = async <T>(bundleId: string, input: unknown): Promise<T> => {
    const response = await fetch(`${coreUrl}/api/bundles/${bundleId}/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${localCredential}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    if (!response.ok) throw new Error(`Core call ${bundleId}: ${response.status} ${await response.text()}`)
    return (await response.json() as { result: T }).result
  }

  const readCoreComponents = async (): Promise<ComponentState[]> => {
    const response = await fetch(`${coreUrl}/api/components`, {
      headers: { authorization: `Bearer ${localCredential}` },
    })
    if (!response.ok) throw new Error(`Core /api/components failed: ${response.status} ${await response.text()}`)
    return (await response.json() as { components: ComponentState[] }).components
  }

  const runCliJson = async <T>(args: string[]): Promise<T> => {
    const { stdout } = await run(process.execPath, ['--import', 'tsx', cliEntry, ...args, '--json'], {
      cwd: resolve('.'),
      timeout: 90_000,
      env: { ...process.env, ICODE_CORE_URL: coreUrl, ICODE_LOCAL_CREDENTIAL: localCredential },
    })
    return JSON.parse(stdout) as T
  }

  await coreCall('account-access', { action: 'register', username: 'localowner', password: 'local-owner-password' })
  await coreCall('account-access', { action: 'claim-device' })
  await coreCall('account-access', { action: 'login', username: 'localowner', password: 'local-owner-password' })
  await coreCall('account-access', { action: 'profile-confirm', displayName: 'localowner' })

  const browser = await launchTestBrowser()
  cleanup.push(() => browser.close())
  const page = await browser.newPage()
  await page.goto(`${uiUrl}/#account`)
  await page.locator('[data-account-status]').waitFor()
  await page.locator('[data-account-nickname]', { hasText: 'localowner' }).waitFor()

  const localPluginDir = join(root, 'local-probe-plugin')
  await writeLocalProbePlugin(localPluginDir, { version: '1.0.0', build: 'build-1' })
  const resolvedPluginDir = resolve(localPluginDir)

  const localCard = () => page.locator('.plugin-market > .resource-grid > article').filter({
    has: page.getByRole('heading', { name: 'local-probe', exact: true, level: 3 }),
  })

  await observeCoreOperation(flow, records, { name: 'plugin.apply', componentId: 'local-probe' }, async (check: Assertions) => {
    const installed = await runCliJson<{ component: ComponentState; local: { path: string } }>(['plugin-install-local', localPluginDir])
    check.equal(installed.component.id, 'local-probe')
    check.equal(installed.component.version, '1.0.0')
    check.equal(installed.component.health, 'healthy')
    check.equal(installed.local.path, resolvedPluginDir)

    const listed = await runCliJson<{ plugins: LocalPluginEntry[] }>(['plugin-local-list'])
    check.equal(listed.plugins.length, 1)
    check.equal(listed.plugins[0]?.id, 'local-probe')
    check.equal(listed.plugins[0]?.version, '1.0.0')
    check.equal(listed.plugins[0]?.enabled, true)
    check.equal(listed.plugins[0]?.local.path, resolvedPluginDir)
    check.equal(listed.plugins[0]?.component?.health, 'healthy')

    const components = await readCoreComponents()
    const installedComponent = components.find(item => item.id === 'local-probe')
    check.ok(installedComponent, 'Core /api/components should include local-probe')
    check.equal(installedComponent?.version, '1.0.0')
    check.equal(installedComponent?.health, 'healthy')
    check.equal(installedComponent?.installation?.enabled, true)

    await page.goto(`${uiUrl}/#extensions?tab=mine`)
    const card = localCard()
    await card.waitFor()
    check.equal(await card.locator('.ui-pill[data-tone="warn"]', { hasText: '本地安装' }).count(), 1)
    check.equal(await card.locator('.ui-pill[data-tone="ok"]', { hasText: '已安装' }).count(), 1)
    check.equal(await card.getByText(`来源：${resolvedPluginDir}`, { exact: true }).count(), 1)
    check.equal(await card.getByText('本机 1.0.0 · 已启用', { exact: true }).count(), 1)
    await card.getByText('正常', { exact: true }).waitFor()
    check.equal(await card.getByRole('button', { name: /停\s*用/, exact: true }).count(), 1)
    check.equal(await card.getByRole('button', { name: /重\s*载/, exact: true }).count(), 1)
    check.equal(await card.getByRole('button', { name: /卸\s*载/, exact: true }).count(), 1)
    check.equal(await card.locator('a[href="#bundle-local-probe"]').count(), 1)

    await page.goto(`${uiUrl}/#extension/local-probe/local-probe-page`)
    await page.getByText('Local native probe build-1 1.0.0', { exact: true }).waitFor()
    check.equal(await page.getByText('Local native probe build-1 1.0.0', { exact: true }).count(), 1)
  })

  await observeCoreOperation(flow, records, { name: 'plugin.call', componentId: 'local-probe' }, async (check: Assertions) => {
    const reply = await coreCall<{ build: string; version: string }>('local-probe', { step: 1 })
    check.equal(reply.build, 'build-1')
    check.equal(reply.version, '1.0.0')
  })

  await writeLocalProbePlugin(localPluginDir, { version: '1.0.0', build: 'build-2' })
  await observeCoreOperation(flow, records, { name: 'plugin.apply', componentId: 'local-probe' }, async (check: Assertions) => {
    const reloaded = await runCliJson<{ plugins: LocalPluginEntry[] }>(['plugin-local-reload', 'local-probe'])
    check.equal(reloaded.plugins.length, 1)
    check.equal(reloaded.plugins[0]?.id, 'local-probe')
    check.equal(reloaded.plugins[0]?.previousVersion, '1.0.0')
    check.equal(reloaded.plugins[0]?.enabled, true)

    await page.goto(`${uiUrl}/#extension/local-probe/local-probe-page`)
    await page.getByText('Local native probe build-2 1.0.0', { exact: true }).waitFor()
    check.equal(await page.getByText('Local native probe build-2 1.0.0', { exact: true }).count(), 1)
  })

  await observeCoreOperation(flow, records, { name: 'plugin.call', componentId: 'local-probe' }, async (check: Assertions) => {
    const reply = await coreCall<{ build: string; version: string }>('local-probe', { step: 2 })
    check.equal(reply.build, 'build-2')
    check.equal(reply.version, '1.0.0')
  })

  await stopGateway()
  await stopCore()
  await observeCoreOperation(flow, records, { name: 'plugins.restore', componentId: 'teams-core', event: 'plugins.restored' }, async (check: Assertions) => {
    ;({ coreUrl, uiUrl } = await bootCoreAndGateway(false))

    const listed = await runCliJson<{ plugins: LocalPluginEntry[] }>(['plugin-local-list'])
    check.equal(listed.plugins.length, 1)
    check.equal(listed.plugins[0]?.id, 'local-probe')
    check.equal(listed.plugins[0]?.version, '1.0.0')
    check.equal(listed.plugins[0]?.enabled, true)
    check.equal(listed.plugins[0]?.local.path, resolvedPluginDir)
    check.equal(listed.plugins[0]?.component?.health, 'healthy')

    const components = await readCoreComponents()
    const restoredComponent = components.find(item => item.id === 'local-probe')
    check.ok(restoredComponent, 'Core /api/components should still include local-probe after restart')
    check.equal(restoredComponent?.version, '1.0.0')
    check.equal(restoredComponent?.health, 'healthy')
    check.equal(restoredComponent?.installation?.enabled, true)

    await page.goto(`${uiUrl}/#extensions?tab=mine`)
    const card = localCard()
    await card.waitFor()
    check.equal(await card.locator('.ui-pill[data-tone="warn"]', { hasText: '本地安装' }).count(), 1)
    check.equal(await card.getByText('本机 1.0.0 · 已启用', { exact: true }).count(), 1)

    await page.goto(`${uiUrl}/#extension/local-probe/local-probe-page`)
    await page.getByText('Local native probe build-2 1.0.0', { exact: true }).waitFor()
    check.equal(await page.getByText('Local native probe build-2 1.0.0', { exact: true }).count(), 1)
  })

  await observeCoreOperation(flow, records, { name: 'plugin.uninstall', componentId: 'local-probe' }, async (check: Assertions) => {
    const uninstalled = await runCliJson<{ plugins: LocalPluginEntry[] }>(['plugin-local-uninstall', 'local-probe'])
    check.deepEqual(uninstalled.plugins, [])

    const listed = await runCliJson<{ plugins: LocalPluginEntry[] }>(['plugin-local-list'])
    check.deepEqual(listed.plugins, [])

    const components = await readCoreComponents()
    check.equal(components.some(item => item.id === 'local-probe'), false)

    await page.goto(`${uiUrl}/#extensions?tab=mine`)
    await page.getByRole('heading', { name: 'local-probe', exact: true, level: 3 }).waitFor({ state: 'detached' })
    await page.locator('.plugin-market [role="status"]', { hasText: '正在加载扩展…' }).waitFor({ state: 'detached' })
    check.equal(await localCard().count(), 0)
    check.equal(await page.locator('.plugin-market [role="alert"]', { hasText: '本地插件清单不可用' }).count(), 0)
  })
})
