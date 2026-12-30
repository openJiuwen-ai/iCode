// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { zipSync, strToU8 } from 'fflate'
import { writeSourceClientLauncher } from '../../../../engineering/development/local-credential.js'
import { currentClientPlatformApis, installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import releaseVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { clientPlatformFiles } from '../../../../engineering/release/contracts/client-platform.js'
import { readPlatformInventory, stagePlatformComponent, writePlatformInventory } from '../../../../framework/client/installation/src/platform-component-store.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { flowTest, type Flow, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { launchTestBrowser, assertLocatorInnerText, openAntdSelectDropdown } from '../../../../engineering/testing/browser.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../engineering/testing/service-pg.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { startUiServer } from '../../../../framework/client/gateway/src/server.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { packAccountAccess } from '../../../foundation/account-access/pack.js'
import { packTeamGroups, packTeamGroupsService } from '../../../foundation/team-groups/pack.js'
import { packAgentResources, packAgentResourcesService } from '../../../domain/agent-resources/pack.js'
import { packProjectManagement } from '../../../foundation/project-management/pack.js'
import { publishObjectKey, type PublicationManagementPage, type PublishedResource, type PublishManifest, type ResourcePackage, type ResourceUploadTicket } from '@icode-teams/internal-agent-domain/agent-resources'
import { packAgentManagement } from '../../../foundation/agent-management/pack.js'
import { checkedUploadTicketTransport, putUploadTicket } from '../../../domain/agent-resources/src/client/upload-transport.js'
import { managementBundles, writeAdapterArtifact } from '../agent-management/adapter-fixture.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { ResourceRemovalPlan } from '@icode-teams/plugin-sdk/foundation/agent-runtime/application-outcome-contract'
import type { SharedConfigurationResource } from '@icode-teams/plugin-sdk/foundation/agent-runtime/configuration-contract'

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const manifestOf = (bundle: ResourcePackage, nonce = randomUUID().replaceAll('-', '')): PublishManifest => {
  const serialized = JSON.stringify(bundle)
  const packageSha = digest(serialized)
  return { definition: bundle.definition, files: bundle.files.map(({ path, sha256, executable }) => ({ path, sha256, ...(executable ? { executable } : {}) })), dependencies: bundle.dependencies, objectKey: publishObjectKey(packageSha, nonce), packageSha256: packageSha, packageBytes: Buffer.byteLength(serialized) }
}

flowTest('real browser obtains a Service published Agent resource into isolated Core', { category: 'business', timeout: 60_000 }, flow => runResourceBrowser(flow, 'library'))
flowTest('real browser uploads and shares an MCP program through trusted Core staging', { category: 'business', timeout: 60_000 }, flow => runResourceBrowser(flow, 'program'))
flowTest('浏览器从自定义位置发现 Skill，另存和发布分别选择附件并保留原链接', { category: 'business', timeout: 90_000 }, flow => runResourceBrowser(flow, 'discovery'))

async function runResourceBrowser(flow: Flow, scenario: 'library' | 'program' | 'discovery'): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'agent-resource-real-flow-'))
  const evidence = process.env.ICODE_AGENT_RESOURCE_EVIDENCE_DIR
  if (evidence) await mkdir(evidence, { recursive: true })
  const database = `agent_resources_${randomUUID().replaceAll('-', '')}`
  const pg = testPgOptions()
  const admin = new Pool({ connectionString: pg.url, max: 1 })
  await admin.query(`CREATE DATABASE "${database}"`); await admin.end()
  const url = new URL(pg.url); url.pathname = `/${database}`
  const priorCredential = process.env.ICODE_LOCAL_CREDENTIAL
  const priorHome = process.env.HOME
  const credential = randomBytes(24).toString('base64url')
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  let business: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let gateway: ReturnType<typeof startUiServer> | undefined
  let browser: Awaited<ReturnType<typeof launchTestBrowser>> | undefined
  const records: TelemetryRecord[] = []
  try {
    business = await createBusinessHost({ dataDir: join(root, 'service'), token: 'management', callToken: 'service', authorizerComponentId: 'account-access-server', pg: { url: url.href, maxConnections: 2 } })
    const install = async (componentId: 'account-access-server' | 'team-groups-server' | 'agent-resources-server', pack: (version: string, file: string) => Promise<unknown>) => {
      const file = join(root, componentId + '.json'); const version = releaseVersions.components[componentId]; await pack(version, file)
      const bytes = await readFile(file)
      const release = { componentId, version, type: 'feature', artifact: 'artifact.json', publisher: 'test', hostApi: JSON.parse(bytes.toString()).hostApi, sha256: sha256(bytes), dependencies: JSON.parse(bytes.toString('utf8')).dependencies }
      const response = await fetch(`${business!.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
      const detail = response.ok ? response.statusText : await response.text()
      await flow.precondition('Service plugin installation succeeds', (check: Assertions) => { check.equal(response.status, 200, `${componentId}: ${detail}`) })
    }
    await install('account-access-server', packAccountService)
    await install('team-groups-server', packTeamGroupsService)
    await install('agent-resources-server', packAgentResourcesService)
    const account = await fetch(`${business.url}/business/account-access-server/call`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { action: 'register', username: 'resource-browser', password: 'resource-password' } }) })
    await flow.precondition('Account registration succeeds', (check: Assertions) => { check.equal(account.status, 200) })
    const user = await account.json() as { userId: string; accessToken: string }
    const callService = async (input: unknown) => {
      const response = await fetch(`${business!.url}/business/agent-resources-server/call`, { method: 'POST', headers: { authorization: `Bearer ${user.accessToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ input }) })
      await flow.precondition('Service publication succeeds', (check: Assertions) => { check.equal(response.status, 200, response.statusText) })
      return response.json() as Promise<Record<string, unknown>>
    }
    const publishResource = async (id: string, version: string, bundle: ResourcePackage) => {
      const requested = manifestOf(bundle)
      const ticket = await callService({ action: 'version.publish.ticket', id, version, manifest: requested }) as ResourceUploadTicket
      const manifest = ticket.objectKey === requested.objectKey ? requested : { ...requested, objectKey: ticket.objectKey }
      let uploadToken: string | undefined
      if ('uploadMode' in ticket && ticket.uploadMode === 'direct') {
        uploadToken = ticket.uploadToken
        await putUploadTicket(checkedUploadTicketTransport(ticket.ticket), Buffer.from(JSON.stringify(bundle), 'utf8'))
      }
      await callService({ action: 'version.publish', id, version, manifest, ...(uploadToken !== undefined ? { uploadToken } : {}) })
    }
    const created = await callService({ action: 'resource.create', owner: { kind: 'personal', subject: user.userId }, visibility: { kind: 'public' }, name: 'browser-mcp', category: 'mcp', toolType: null })
    await publishResource(created.id as string, '1.0.0', { definition: { category: 'mcp', name: 'browser-mcp', toolType: null, payload: { kind: 'mcp', transport: 'http', url: 'https://example.test/mcp' } }, files: [], dependencies: [] })
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), agentToken: 'resource-agent', businessUrl: business.url, businessToken: 'management' })
    const postControl = async <T>(path: string, input: unknown, token?: string): Promise<T> => {
      const response = await fetch(`${control!.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(input) })
      await flow.precondition('Control setup succeeds', (check: Assertions) => { check.equal(response.ok, true, response.statusText) })
      return response.json() as Promise<T>
    }
    const session = await postControl<Session>('/api/admin/bootstrap', { username: 'resource-admin', password: 'resource-admin-password' })
    const node = await postControl<NodeRegistration>('/api/nodes/register', { hostname: 'resource-browser', platform: process.platform }, session.accessToken)
    const bundles = await managementBundles(join(root, 'bundles'))
    if (scenario === 'discovery') {
      const home = join(root, 'home')
      await mkdir(home)
      process.env.HOME = home
      for (const [id, pack] of [['team-groups', packTeamGroups], ['project-management', packProjectManagement]] as const) {
        bundles.push(await writeAdapterArtifact(join(root, id), await pack(releaseVersions.components[id], join(root, id + '.json'))))
      }
    }
    const accountIndex = bundles.findIndex(item => item.manifest.id === 'account-access')
    if (accountIndex < 0) throw new Error('management account fixture missing')
    bundles[accountIndex] = await writeAdapterArtifact(join(root, 'current-account'), await packAccountAccess(releaseVersions.components['account-access'], join(root, 'current-account.json')))
    const managementIndex = bundles.findIndex(item => item.manifest.id === 'agent-management')
    if (managementIndex < 0) throw new Error('management fixture missing')
    bundles[managementIndex] = await writeAdapterArtifact(join(root, 'current-management'), await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'current-management.json')))
    const resources = await packAgentResources(releaseVersions.components['agent-resources'], join(root, 'agent-resources.json'))
    const directory = join(root, 'agent-resources-bundle'); await mkdir(directory)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(resources.manifest))
    for (const [name, content] of Object.entries(resources.files)) await writeFile(join(directory, name), content)
    await installClientPlatformFixture(join(root,'client'), {}, currentClientPlatformApis)
    const platform = await readPlatformInventory(join(root, 'client'))
    const coreBytes = Buffer.from(JSON.stringify({ componentId: 'client-core', version: releaseVersions.components['client-core'], files: Object.fromEntries(clientPlatformFiles['client-core'].map(file => [file, Buffer.from('export {};').toString('base64')])), supportedUiApis: [...SUPPORTED_UI_API_VERSIONS] }))
    const coreReference = { componentId: 'client-core' as const, version: releaseVersions.components['client-core'], sha256: sha256(coreBytes) }
    await stagePlatformComponent(join(root, 'client'), coreReference, coreBytes)
    await writePlatformInventory(join(root, 'client'), platform.components.map(item => item.componentId === 'client-core' ? coreReference : item))
    const sourceLauncher = scenario === 'discovery' ? await writeSourceClientLauncher(join(root, 'source-cli'), 'http://127.0.0.1:1') : undefined
    core = await startCore({ credential, sourceLauncher, dataDir: join(root, 'client'), controlUrl: control.url, nodeId: node.nodeId, nodeCredential: node.credential, businessUrl: business.url, initialBundles: [...bundles, { manifest: resources.manifest, artifactPath: directory }], recordTelemetry: record => records.push(record) })
    gateway = startUiServer(0, `http://127.0.0.1:${core.port}`, { dataDir: join(root, 'client'), nodeId: node.nodeId, daemonUrl: `http://127.0.0.1:${core.port}` })
    await once(gateway, 'listening')
    const address = gateway.address() as { port: number }
    const clientLogin = await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'login', username: 'resource-browser', password: 'resource-password' }) })
    await flow.precondition('Client account login succeeds', (check: Assertions) => { check.equal(clientLogin.status, 200) })
    const clientConfirm = await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'profile-confirm', displayName: 'resource-browser' }) })
    await flow.precondition('Client account confirms its member profile', (check: Assertions) => { check.equal(clientConfirm.status, 200) })
    browser = await launchTestBrowser()
    const page = await browser.newPage()
    const browserFailures: Array<{ path: string; status?: number; error?: string }> = []
    page.on('response', response => {
      if (response.status() >= 400 && browserFailures.length < 20) browserFailures.push({ path: new URL(response.url()).pathname, status: response.status() })
    })
    page.on('requestfailed', request => {
      if (browserFailures.length < 20) browserFailures.push({ path: new URL(request.url()).pathname, error: request.failure()?.errorText })
    })
    await page.goto(`http://127.0.0.1:${address.port}/#account`)
    await page.locator('[data-account-status]').waitFor()
    await page.locator('[data-account-nickname]', { hasText: 'resource-browser' }).waitFor()
    const coreCall = async <T>(body: unknown, expectedIdentity?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${core!.port}/api/bundles/agent-resources/${expectedIdentity ? 'call-bound' : 'call'}`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...(expectedIdentity ? { 'x-icode-expected-identity': JSON.stringify(expectedIdentity), 'x-icode-business-call-timeout-ms': '600000' } : {}) }, body: JSON.stringify(body) })
      return { status: res.status, data: await res.json() as { result: T } }
    }
    const target = { kind: 'new', owner: { kind: 'personal', subject: user.userId }, visibility: { kind: 'public' } }
    if (scenario === 'library') {
      await page.goto(`http://127.0.0.1:${address.port}/#resources`)
      await page.getByText('browser-mcp').first().waitFor({ timeout: 5000 }).catch(async error => { throw new Error(`${String(error)}\n${JSON.stringify(browserFailures)}\n${(await page.locator('body').innerText()).slice(0, 3000)}`) })
      if (evidence) await page.screenshot({ path: join(evidence, 'resource-market.png'), fullPage: true })
      await page.getByRole('button', { name: '获取', exact: true }).click()
      const obtainStart = records.length
      await page.getByRole('dialog').getByRole('button', { name: '确认' }).click()
      await page.getByText('已获取到我的资源').waitFor()
      await page.goto(`http://127.0.0.1:${address.port}/#subscriptions`)
      await page.getByText('browser-mcp').first().waitFor()
      if (evidence) await page.screenshot({ path: join(evidence, 'my-resources.png'), fullPage: true })
      const response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/agent-resources/call`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'local.list' }) })
      const result = await response.json() as { result: { catalog: { resources: Array<{ name: string }> }; acquired: unknown[] } }
      const obtained = records.slice(obtainStart).find(record => record.kind === 'span' && record.name === 'core.bundle_call' && record.attributes?.['url.path'] === '/api/bundles/agent-resources/call')
      const operation = flow.operation({ name: 'core.bundle_call', componentId: 'client-core', terminal: 'ok', operationId: () => obtained?.operationId, read: () => records.filter(record => record.operationId === obtained?.operationId), checkpoints: { obtained: { event: 'http.request.result', attributes: { 'url.path': '/api/bundles/agent-resources/call', outcome: 'ok' } } } })
      await operation.checkpoint('obtained', (check: Assertions) => {
        check.equal(response.status, 200)
        check.equal(result.result.catalog.resources[0].name, 'browser-mcp')
        check.equal(result.result.acquired.length, 1)
      })
      const reviewStart = records.length
      const review = await fetch(`http://127.0.0.1:${core.port}/api/bundles/agent-resources/call`, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'resource.get', id: created.id, version: '1.0.0' }) })
      const reviewed = await review.json() as { result: { resource: { name: string }; bundle: { definition: { name: string } } } }
      const reviewedSpan = records.slice(reviewStart).find(record => record.kind === 'span' && record.name === 'core.bundle_call' && record.attributes?.['url.path'] === '/api/bundles/agent-resources/call')
      const reviewOperation = flow.operation({ name: 'core.bundle_call', componentId: 'client-core', terminal: 'ok', operationId: () => reviewedSpan?.operationId, read: () => records.filter(record => record.operationId === reviewedSpan?.operationId), checkpoints: { reviewed: { event: 'http.request.result', attributes: { 'url.path': '/api/bundles/agent-resources/call', outcome: 'ok' } } } })
      await reviewOperation.checkpoint('reviewed', (check: Assertions) => {
        check.equal(review.status, 200)
        check.equal(reviewed.result.resource.name, 'browser-mcp')
        check.equal(reviewed.result.bundle.definition.name, 'browser-mcp')
      })
      const localModel = await coreCall<{ id: string }>({ action: 'local.create-model', model: { name: 'streamed-model', provider: 'openai', modelId: 'gpt-5' } })
      const preparedModel = await coreCall<{ packageSha256: string; sourceFingerprint: string; needsCopy: boolean; identity: unknown }>({ action: 'publish.prepare', stage: 'content', localId: localModel.data.result.id, target })
      const publishStart = records.length
      const publishedModel = await coreCall<{ state: string; publication: { id: string; versions: Array<{ version: string; sha256: string }> } }>({ action: 'version.publish', target, version: '1.0.0', localId: localModel.data.result.id, reviewedPackageSha256: preparedModel.data.result.packageSha256, sourceFingerprint: preparedModel.data.result.sourceFingerprint, createCopy: preparedModel.data.result.needsCopy, identity: preparedModel.data.result.identity }, preparedModel.data.result.identity)
      const fetchedModel = await coreCall<{ resource: { name: string }; bundle: { definition: { name: string } } }>({ action: 'resource.get', id: publishedModel.data.result.publication.id, version: '1.0.0' })
      const publishSpan = records.slice(publishStart).find(record => record.kind === 'span' && record.name === 'core.bundle_call' && record.attributes?.['url.path'] === '/api/bundles/agent-resources/call-bound')
      const publishOperation = flow.operation({ name: 'core.bundle_call', componentId: 'client-core', terminal: 'ok', operationId: () => publishSpan?.operationId, read: () => records.filter(record => record.operationId === publishSpan?.operationId), checkpoints: { published: { event: 'http.request.result', attributes: { 'url.path': '/api/bundles/agent-resources/call-bound', outcome: 'ok' } } } })
      await publishOperation.checkpoint('published', (check: Assertions) => {
        check.equal(publishedModel.status, 200)
        check.equal(publishedModel.data.result.state, 'published')
        check.equal(publishedModel.data.result.publication.versions[0]?.sha256, preparedModel.data.result.packageSha256)
        check.equal(fetchedModel.status, 200)
        check.equal(fetchedModel.data.result.bundle.definition.name, 'streamed-model')
      })
      await page.goto(`http://127.0.0.1:${address.port}/#publications`)
      const publicationCard = page.locator('article.arc-pub-row').filter({ has: page.getByRole('heading', { name: 'streamed-model', exact: true }) })
      await publicationCard.getByRole('button', { name: '归属与共享范围' }).waitFor()
      const manage = async (action: string, perform: () => Promise<void>, verify: (check: Assertions, item: PublishedResource) => void) => {
        const start = records.length
        const response = page.waitForResponse(reply => reply.url().endsWith('/api/bundles/agent-resources/call-bound') && reply.request().postDataJSON()?.action === action)
        await perform()
        const reply = await response; await reply.finished()
        const fresh = await coreCall<PublicationManagementPage>({ action: 'publication.list', view: 'management' })
        const span = records.slice(start).find(record => record.kind === 'span' && record.name === 'core.bundle_call' && record.attributes?.['url.path'] === '/api/bundles/agent-resources/call-bound')
        const management = flow.operation({ name: 'core.bundle_call', componentId: 'client-core', terminal: 'ok', operationId: () => span?.operationId, read: () => records.filter(record => record.operationId === span?.operationId), checkpoints: { managed: { event: 'http.request.result', attributes: { 'url.path': '/api/bundles/agent-resources/call-bound', outcome: 'ok' } } } })
        await management.checkpoint('managed', (check: Assertions) => {
          check.equal(reply.status(), 200); check.equal(fresh.status, 200)
          check.equal(fresh.data.result.contractVersion, 1); check.equal(fresh.data.result.guard, 'management-revision-v1')
          const item = fresh.data.result.cards.find(card => card.publication.id === publishedModel.data.result.publication.id)!
          check.match(reply.request().postDataJSON().expectedManagementRevision, /^v1:[a-f0-9]{64}$/)
          verify(check, item.publication)
        })
      }
      await manage('resource.ownership', async () => {
        await publicationCard.getByRole('button', { name: '归属与共享范围' }).click()
        await page.getByRole('dialog').getByRole('combobox', { name: '共享范围' }).selectOption({ label: '仅自己' })
        await page.getByRole('dialog').getByRole('button', { name: '确定', exact: true }).click()
      }, (check: Assertions, item) => { check.deepEqual(item.visibility, { kind: 'private' }) })
      await publicationCard.getByText('仅自己', { exact: false }).waitFor()
      await manage('resource.withdraw', async () => {
        await publicationCard.getByRole('button', { name: '下架', exact: true }).click()
        await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click()
      }, (check: Assertions, item) => { check.equal(item.status, 'withdrawn'); check.equal(item.versions[0]?.withdrawn, undefined) })
      await publicationCard.getByRole('button', { name: '重新上架', exact: true }).waitFor()
      await manage('resource.relist', async () => {
        await publicationCard.getByRole('button', { name: '重新上架', exact: true }).click()
        await page.getByRole('dialog').getByRole('button', { name: '确认', exact: true }).click()
      }, (check: Assertions, item) => { check.equal(item.status, 'published'); check.equal(item.versions[0]?.version, '1.0.0') })
      await flow.precondition('The local library is empty before restoring the account history', async (check: Assertions) => {
        const list = () => coreCall<{ catalog: { resources: SharedConfigurationResource[] } }>({ action: 'local.list' })
        const before = await list()
        check.equal(before.status, 200)
        check.deepEqual(before.data.result.catalog.resources.map(item => item.name).sort(), ['browser-mcp', 'streamed-model'])
        for (const item of before.data.result.catalog.resources) {
          const preview = await coreCall<ResourceRemovalPlan>({ action: 'local.remove-plan', localId: item.id })
          check.equal(preview.status, 200, `Could not preview removal of ${item.name}`)
          const plan = preview.data.result
          check.equal(plan.resourceRevision, item.revision)
          check.equal(plan.applications.length, 0)
          check.equal(!!plan.mcp, item.category === 'mcp')
          const removed = await coreCall({
            action: 'local.remove', localId: item.id, expectedRevision: plan.revision, expectedResourceRevision: plan.resourceRevision,
            ...(plan.mcp ? { mcpRemoval: { plan: plan.mcp, deleteIds: [] } } : {}),
            accountCleanup: { mode: 'skip', reason: 'Isolated recovery acceptance keeps account history' },
          })
          check.equal(removed.status, 200, `Could not remove ${item.name} before recovery`)
        }
        const empty = await list()
        check.equal(empty.status, 200)
        check.equal(empty.data.result.catalog.resources.length, 0)
      })
      await page.goto(`http://127.0.0.1:${address.port}/#subscriptions`)
      await page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
      await page.getByRole('tab', { name: '已添加' }).click()
      await page.getByRole('button',{name:'恢复历史获取'}).click()
      const restoreStart=records.length
      const restoreResponse=page.waitForResponse(reply=>reply.url().endsWith('/api/bundles/agent-resources/call-bound')&&reply.request().postDataJSON()?.action==='acquisition.restore')
      await page.getByRole('dialog').getByRole('button',{name:'恢复选中项'}).click()
      const restoreReply=await restoreResponse;await restoreReply.finished()
      await page.getByRole('heading',{name:'恢复结果',exact:true}).waitFor()
      const restoredLocal=await coreCall<{catalog:{resources:Array<{name:string}>};acquired:unknown[];published:unknown[]}>({action:'local.list'})
      const restoredHistory=await coreCall<Array<{kind:string}>>({action:'acquisition.list'})
      const restoreSpan=records.slice(restoreStart).find(record=>record.kind==='span'&&record.name==='core.bundle_call'&&record.attributes?.['url.path']==='/api/bundles/agent-resources/call-bound')
      const recovery=flow.operation({name:'core.bundle_call',componentId:'client-core',terminal:'ok',operationId:()=>restoreSpan?.operationId,read:()=>records.filter(record=>record.operationId===restoreSpan?.operationId),checkpoints:{restored:{event:'http.request.result',attributes:{'url.path':'/api/bundles/agent-resources/call-bound',outcome:'ok'}}}})
      await recovery.checkpoint('restored',async(check:Assertions)=>{
        check.equal(restoreReply.status(),200)
        check.match(restoreReply.request().postDataJSON().expectedAcquisitionRevision,/^v1:[a-f0-9]{64}$/)
        check.deepEqual(restoredLocal.data.result.catalog.resources.map(item=>item.name).sort(),['browser-mcp','streamed-model'])
        check.equal(restoredLocal.data.result.acquired.length,2);check.equal(restoredLocal.data.result.published.length,0)
        check.equal(restoredHistory.data.result.length,2);check.equal(restoredHistory.data.result.every(item=>item.kind==='shared'),true)
        await assertLocatorInnerText(page.getByRole('dialog'), /✓ streamed-model@1\.0\.0/, { assertions: check })
      })
    } else if (scenario === 'discovery') {
      const name = 'browser-skill'
      const directory = join(root, '本地目录')
      const source = join(directory, name)
      const docs = join(root, '外部资料')
      const linked = 'references/使用 说明.md'
      const main = `---\nname: ${name}\ndescription: 浏览器测试\n---\n查看[手册](<${linked}>)`
      const attachment = '外部文档内容'
      await mkdir(source, { recursive: true })
      await mkdir(docs)
      await writeFile(join(source, 'SKILL.md'), main)
      await writeFile(join(source, 'check.test.ts'), 'local test')
      await writeFile(join(source, '.env.local'), 'MODE=demo')
      await writeFile(join(docs, '使用 说明.md'), attachment)
      await symlink(docs, join(source, 'references'), 'dir')
      await page.goto(`http://127.0.0.1:${address.port}/#subscriptions`)
      await page.getByRole('tab', { name: '本地发现', selected: true }).waitFor()
      await page.getByRole('button', { name: '发现位置' }).first().click()
      const dialog = page.getByRole('dialog')
      await dialog.getByLabel('自定义目录路径').fill(directory)
      if (evidence) await page.screenshot({ path: join(evidence, 'discovery-location.png'), fullPage: true })
      await dialog.getByRole('button', { name: '添加', exact: true }).click()
      await dialog.getByRole('checkbox', { name: '本地目录', checked: true }).waitFor()
      if (evidence) await page.screenshot({ path: join(evidence, 'discovery-save.png'), fullPage: true })
      await dialog.getByRole('button', { name: '保存并查找' }).click()
      const hit = page.locator('[data-hit]').filter({ hasText: name })
      await hit.getByRole('button', { name, exact: true }).click()
      await hit.getByText('浏览器测试', { exact: true }).waitFor()
      await hit.getByRole('button', { name: '添加到我的资源' }).click()
      await hit.getByRole('button', { name: '查看卡片' }).click()
      const sourceCard = page.locator('[data-local-id]').filter({ has: page.getByRole('heading', { name, exact: true }) })
      const file = (path: string) => dialog.getByRole('checkbox', { name: path, exact: true })
      const selection = async () => {
        await dialog.getByText('正文引用的文件未包含 ' + linked, { exact: true }).waitFor()
        await dialog.getByText('正在核对…', { exact: true }).waitFor({ state: 'hidden' })
        await dialog.getByRole('group', { name: '选择 Skill 文件' }).scrollIntoViewIfNeeded()
        return {
          mainRequired: await file('SKILL.md').isDisabled() && await file('SKILL.md').isChecked(),
          tests: await file('check.test.ts').isChecked(),
          config: await file('.env.local').isChecked(),
          attachment: await file(linked).isChecked(),
        }
      }
      const list = () => coreCall<{ catalog: { resources: SharedConfigurationResource[] } }>({ action: 'local.list' })
      const before = (await list()).data.result.catalog.resources
      await sourceCard.getByRole('button', { name: '另存本地副本' }).waitFor()
      if (evidence) await page.screenshot({ path: join(evidence, 'discovery-card.png'), fullPage: true })
      await sourceCard.getByRole('button', { name: '另存本地副本' }).click()
      const copyDefaults = await selection()
      if (evidence) await page.screenshot({ path: join(evidence, 'discovery-copy.png'), fullPage: true })
      await file('check.test.ts').uncheck()
      await file(linked).check()
      await dialog.getByRole('button', { name: '确定', exact: true }).click()
      await page.getByRole('heading', { name: name + '-local', exact: true }).waitFor()
      await sourceCard.getByRole('button', { name: '发布', exact: true }).click()
      const publishDefaults = await selection()
      if (evidence) await page.screenshot({ path: join(evidence, 'discovery-publish.png'), fullPage: true })
      await dialog.getByRole('button', { name: '选入', exact: true }).click()
      await dialog.getByRole('button', { name: '下一步', exact: true }).click()
      await dialog.getByRole('heading', { name: '核对共享内容与差异' }).waitFor()
      const publishStart = records.length
      const [publication] = await Promise.all([
        page.waitForResponse(response => response.url().endsWith('/api/bundles/agent-resources/call-bound') && response.request().postDataJSON()?.action === 'version.publish'),
        dialog.getByRole('button', { name: '发布', exact: true }).click(),
      ])
      await page.getByText('「browser-skill」v1.0.0 已发布。', { exact: true }).waitFor()
      const { result } = await publication.json() as { result: { publication: PublishedResource } }
      const downloaded = await coreCall<{ bundle: ResourcePackage }>({ action: 'resource.get', id: result.publication.id, version: '1.0.0' })
      const after = (await list()).data.result.catalog.resources
      const publishedSpan = records.slice(publishStart).find(record => record.kind === 'span' && record.name === 'core.bundle_call' && record.attributes?.['url.path'] === '/api/bundles/agent-resources/call-bound')
      const operation = flow.operation({ name: 'core.bundle_call', componentId: 'client-core', terminal: 'ok', operationId: () => publishedSpan?.operationId, read: () => records.filter(record => record.operationId === publishedSpan?.operationId), checkpoints: { published: { event: 'http.request.result', attributes: { 'url.path': '/api/bundles/agent-resources/call-bound', outcome: 'ok' } } } })
      await operation.checkpoint('published', async (check: Assertions) => {
        check.deepEqual(before.map(item => item.name), [name])
        check.equal(before[0].payload.kind === 'skill' && before[0].payload.directory, source)
        check.deepEqual(copyDefaults, { mainRequired: true, tests: true, config: true, attachment: false })
        check.deepEqual(publishDefaults, { mainRequired: true, tests: false, config: false, attachment: false })
        check.deepEqual(after.find(item => item.id === before[0].id), before[0])
        const copy = after.find(item => item.name === name + '-local')?.payload
        if (copy?.kind !== 'skill') throw new Error('未找到另存的 Skill')
        check.notEqual(copy.directory, source)
        check.deepEqual((await readdir(copy.directory)).sort(), ['.env.local', 'SKILL.md', 'references'])
        check.ok((await lstat(join(copy.directory, 'references'))).isDirectory())
        check.equal(await readFile(join(copy.directory, linked), 'utf8'), attachment)
        check.equal(downloaded.status, 200)
        const { bundle } = downloaded.data.result
        check.deepEqual(bundle.files.map(item => item.path).sort(), ['SKILL.md', linked])
        const contents = (path: string) => Buffer.from(bundle.files.find(item => item.path === path)!.content, 'base64').toString('utf8')
        check.equal(contents('SKILL.md'), main)
        check.equal(contents(linked), attachment)
        check.equal(JSON.stringify(bundle).includes(root), false)
        check.ok((await lstat(join(source, 'references'))).isSymbolicLink())
        check.equal(await readFile(join(docs, '使用 说明.md'), 'utf8'), attachment)
        check.equal(await readFile(join(source, 'SKILL.md'), 'utf8'), main)
        check.equal(await readFile(join(source, 'check.test.ts'), 'utf8'), 'local test')
        check.equal(await readFile(join(source, '.env.local'), 'utf8'), 'MODE=demo')
      })
    } else {
      await page.goto(`http://127.0.0.1:${address.port}/#subscriptions`)
      const program = Buffer.from('process.stdin.resume()\n')
      await page.getByRole('button', { name: /添加资源/ }).click()
      await page.getByText('创建 MCP', { exact: true }).click()
      const importDialog = page.getByRole('dialog')
      await importDialog.locator('input[type=file]').setInputFiles({ name: 'program.zip', mimeType: 'application/zip', buffer: Buffer.from(zipSync({ 'server.js': program, 'alternative.js': strToU8('export {}') })) })
      await importDialog.getByText('文件已上传，点击可替换', { exact: true }).waitFor()
      await importDialog.getByLabel('MCP 名称').fill('browser-file-mcp')
      const programTypeDropdown = await openAntdSelectDropdown(page, importDialog.getByRole('combobox', { name: '程序类型', exact: true }))
      await programTypeDropdown.getByText('Node.js', { exact: true }).click()
      await importDialog.getByRole('combobox', { name: '入口', exact: true }).fill('server')
      await importDialog.getByRole('combobox', { name: '入口', exact: true }).press('ArrowDown')
      await importDialog.getByRole('combobox', { name: '入口', exact: true }).press('Enter')
      await importDialog.getByRole('button', { name: '识别并预览', exact: true }).click()
      await importDialog.getByRole('button', { name: '确认添加', exact: true }).waitFor({ timeout: 5000 }).catch(async error => { throw new Error(`${String(error)}\n${await importDialog.innerText()}`) })
      const importStart = records.length
      await importDialog.getByRole('button', { name: '确认添加', exact: true }).click()
      await importDialog.waitFor({ state: 'hidden' })
      const imported = await coreCall<{ catalog: { resources: SharedConfigurationResource[] } }>({ action: 'local.list' })
      const card = imported.data.result.catalog.resources.find(resource => resource.name === 'browser-file-mcp')!
      const prepared = await coreCall<{ packageSha256: string; sourceFingerprint: string; needsCopy: boolean; identity: unknown }>({ action: 'publish.prepare', stage: 'content', localId: card?.id, target })
      const published = await coreCall<{ state: string; publication: PublishedResource }>({ action: 'version.publish', target, version: '1.0.0', localId: card?.id, reviewedPackageSha256: prepared.data.result.packageSha256, sourceFingerprint: prepared.data.result.sourceFingerprint, createCopy: prepared.data.result.needsCopy, identity: prepared.data.result.identity }, prepared.data.result.identity)
      const downloaded = await coreCall<{ bundle: ResourcePackage }>({ action: 'resource.get', id: published.data.result.publication.id, version: '1.0.0' })
      const importSpan = records.slice(importStart).find(record => record.kind === 'span' && record.name === 'core.bundle_call' && record.attributes?.['url.path'] === '/api/bundles/agent-resources/call-bound')
      const importOperation = flow.operation({ name: 'core.bundle_call', componentId: 'client-core', terminal: 'ok', operationId: () => importSpan?.operationId, read: () => records.filter(record => record.operationId === importSpan?.operationId), checkpoints: { shared: { event: 'http.request.result', attributes: { 'url.path': '/api/bundles/agent-resources/call-bound', outcome: 'ok' } } } })
      await importOperation.checkpoint('shared', (check: Assertions) => {
        check.equal(imported.status, 200); check.equal(card?.payload.kind, 'mcp')
        check.equal(card?.payload.kind === 'mcp' && card.payload.distribution?.type, 'bundle')
        check.equal(card?.payload.kind === 'mcp' && card.payload.distribution?.type === 'bundle' && card.payload.distribution.entry, 'server.js')
        check.equal(published.status, 200); check.equal(published.data.result.state, 'published')
        check.equal(published.data.result.publication.versions[0]?.mcpDistributionVersion, 1)
        check.equal(downloaded.status, 200)
        check.equal(downloaded.data.result.bundle.files.length, 2)
        check.deepEqual(Buffer.from(downloaded.data.result.bundle.files.find(file => file.path === 'server.js')!.content, 'base64'), program)
        check.equal(JSON.stringify(downloaded.data.result.bundle).includes(root), false)
      })
    }
  } finally {
    await browser?.close()
    if (gateway) await new Promise<void>(resolve => gateway!.close(() => resolve()))
    await core?.close(); await control?.close(); await business?.close()
    if (priorCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = priorCredential
    if (priorHome === undefined) delete process.env.HOME; else process.env.HOME = priorHome
    await rm(root, { recursive: true, force: true })
    const cleanup = new Pool({ connectionString: pg.url, max: 1 })
    try { await cleanup.query(`DROP DATABASE "${database}" WITH (FORCE)`) } finally { await cleanup.end() }
  }
}
