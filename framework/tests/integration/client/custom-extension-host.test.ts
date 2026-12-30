// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { caseTest, checkpoint, flowTest, type Flow, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { CustomExtensionHost } from '../../../client/core/src/extensions/host.js'
import { checkedExtensionManifest } from '../../../client/shared/extension-contracts/validation.js'
import { validateUiContribution } from '../../../client/ui/src/contracts/ui-contributions.js'
import { navigationGroups, type PageNavigation } from '../../../client/ui/src/contracts/navigation.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { clientPlatformFiles } from '../../../../engineering/release/contracts/client-platform.js'
import type { FrozenHostPlan } from '../../../../operations/applications/deployment/contracts/deployment-plan.js'
import { readPlatformInventory } from '../../../client/installation/src/platform-component-store.js'

caseTest('navigation declarations require UI API 5 and preserve the existing ungrouped contract', { category: 'unit', reason: 'Exercises the production Native and external manifest validators across supported versions, grouping modes and invalid navigation metadata.' }, () => {
  const native = { id: 'dashboard', slot: 'page' as const, title: 'Dashboard' }
  const external = { id: 'dashboard', name: 'Dashboard', version: '1', publisher: 'Test', type: 'h5', hostApi: '3', entry: 'index.html', permissions: [], contributions: { pages: [{ id: 'dashboard', title: 'Dashboard' }] } }
  for (const uiApi of ['2', '3', '4', '5']) validateUiContribution(native, uiApi)
  for (const type of ['h5', 'miniapp']) {
    checkpoint.deepEqual(checkedExtensionManifest({ ...external, type }), { ...external, type })
    for (const group of navigationGroups) {
      const page = { ...native, groupId: group.id, icon: 'appstore' as const, order: -3, when: { team: 'required' as const } }
      validateUiContribution(page, '5')
      const externalPage = { id: page.id, title: page.title, groupId: page.groupId, icon: page.icon, order: page.order, when: page.when }
      const manifest = { ...external, type, uiApi: '5', contributions: { pages: [externalPage] } }
      checkpoint.deepEqual(checkedExtensionManifest(manifest), manifest)
      for (const uiApi of [undefined, '2', '3', '4']) {
        checkpoint.throws(() => validateUiContribution(page, uiApi), /UI API 5/)
        checkpoint.throws(() => checkedExtensionManifest({ ...manifest, uiApi }), /UI API/)
      }
    }
  }
  for (const invalid of [
    { ...native, groupId: 'missing' }, { ...native, groupId: '' }, { ...native, groupId: null },
    { ...native, groupId: 'settings' }, { ...native, groupId: 'extensions' },
    { ...native, groupId: 'team', hostPage: 'work' },
    { ...native, slot: 'settings', groupId: 'team' }, { ...native, slot: 'card', target: 'home.activity', groupId: 'team' },
    { ...native, groupId: 'team', order: Infinity }, { ...native, groupId: 'team', icon: 'unknown' },
    { ...native, groupId: 'team', when: { role: 'admin' } },
  ]) checkpoint.throws(() => validateUiContribution(invalid as never, '5'), /UI/)
  for (const page of [
    { id: 'dashboard', title: 'Dashboard', groupId: 'missing' },
    { id: 'dashboard', title: 'Dashboard', hostPage: 'work' },
    { id: 'dashboard', title: 'Dashboard', order: 'first' },
    { id: 'dashboard', title: 'Dashboard', when: { team: 'optional' } },
  ]) checkpoint.throws(() => checkedExtensionManifest({ ...external, uiApi: '5', contributions: { pages: [page] } }), /page contribution|UI/)
  checkpoint.throws(() => checkedExtensionManifest({ ...external, contributions: { pages: [external.contributions.pages[0], external.contributions.pages[0]] } }), /duplicate page/)
  checkpoint.throws(() => checkedExtensionManifest({ ...external, uiApi: '6' }), /UI API/)
})

caseTest('custom extension runtime consumes the supplied installation capability without owning its persistence', { category: 'unit', reason: 'Protects required capability injection; existing Core flows exercise real inventory, installation, bridge and resources.' }, async () => {
  let constructed = 0
  let restored = 0
  const bundles = { persistent: false, installed: () => [], loaded: new Map(), components: () => [] }
  const host = new CustomExtensionHost(bundles as never, { components: () => [] }, () => {
    constructed++
    return { restore: async () => { restored++ } } as never
  })
  await host.restore()
  checkpoint.equal(constructed, 1, 'the runtime must connect the supplied owner implementation')
  checkpoint.equal(restored, 1, 'restore must reach the supplied inventory writer')
})
import { observedOperation, bindObservedOperation, observedTestContext } from '../../../../engineering/testing/observed-operation-flow.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ExtensionManifest } from '../../../client/shared/extension-contracts/extension-manifest.js'
import { sha256, signRelease } from '../../../../engineering/release/src/releases.js'
import { startCore } from '../../../client/core/src/runtime.js'
import { startDaemon } from '../../../client/daemon/src/runtime.js'
import { packSampleBundle } from '../../../../engineering/tests/fixtures/tool-management/client-pack.js'
import { type BundleArtifact } from '../../../../engineering/tests/fixtures/tool-management/server-pack.js'
import { packMiniApp } from '../../../client/core/examples/extensions/samples.js'
import { startCustomExtensionSampleSource } from '../../../client/core/examples/extensions/sample-source.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

caseTest('extension inventory builds one runtime component snapshot per list', { category: 'unit', reason: 'Protects the local-state hot path from rebuilding the full runtime component map once per installed plugin.' }, () => {
  let components = 0
  const inventory = ['one', 'two', 'three'].map(id => ({
    current: { manifest: { id, name: id, version: '1.0.0', publisher: 'Test', hostApi: '3', contributions: [] }, digest: `${id}-digest` },
    enabled: true,
  }))
  const bundles = {
    persistent: false,
    installedReferences: () => inventory,
    loaded: new Map(),
    components: () => { components++; return inventory.map(entry => ({ id: entry.current.manifest.id, version: '1.0.0', health: 'healthy' })) },
    directory: () => '/tmp/extension',
  }
  const installation = {
    entries: () => new Map(),
    values: () => [],
    read: () => undefined,
    dropNative: () => {},
    projectNative: () => {},
  }
  const host = new CustomExtensionHost(bundles as never, { components: () => [] }, () => installation as never)
  host.list()
  checkpoint.equal(components, 1, 'one list call must reuse one runtime component snapshot')
})

caseTest('UI API 5 npm admission rejects a host without an actual platform capability port', { category: 'unit', reason: 'Checks the required assembly port before any third-party business code or artifact is loaded; real Core flows cover verified metadata and lifecycle transitions.' }, async () => {
  const observed = observedTestContext('missing-ui-capabilities')
  const host = new BundleHost(observed.context, createClientInstallationServices(undefined, undefined), createPluginIsolationObservation)
  try {
    await host.restore()
    await checkpoint.rejects(host.applyMarket({ id: 'ui-five', version: '1.0.0', hostApi: '6', sourceKind: 'third-party', uiApi: '5', ui: 'ui.js', business: 'business.js', contract: 'contract.js' }, join(tmpdir(), 'never-read-ui-five'), {
      name: '@teams-user-11111111-1111-4111-8111-111111111111/ui-five', registry: 'https://registry.example.com',
    }), /requires verified UI host capabilities/)
    checkpoint.equal(host.loaded.size, 0)
    checkpoint.deepEqual(host.installed(), [])
  } finally { await host.close(); await observed.context.fiber.dispose() }
})

function extensionHttp(flow: Flow, records: TelemetryRecord[]) {
  return <T>(path: string, method: string, status: number, body: (assert: Assertions) => Promise<T>) => observedOperation(flow, () => records, {
    name: path.endsWith('/call') ? 'core.bundle_call' : path.startsWith('/api/extensions') ? 'core.extension' : 'core.local_api',
    componentId: 'client-core', terminal: status >= 400 ? 'error' : 'ok', event: 'http.request.result',
    attributes: { 'http.request.method': method, 'url.path': path, 'http.response.status_code': status, outcome: status >= 400 ? 'error' : 'ok' },
  }, body)
}

const keys = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const h5Manifest = (entry = './index.html', version = '1.0.0'): ExtensionManifest => ({
  id: 'sample-h5', name: 'Sample H5', version, publisher: 'Test', type: 'h5', hostApi: '3', entry,
  permissions: ['client.state.read', 'action.invoke', 'navigation.open'], contributions: { pages: [{ id: 'dashboard', title: 'Dashboard' }] },
})

async function h5Server(id = 'sample-h5', navigation?: PageNavigation) {
  let mini: { release: unknown, artifact: Buffer } | undefined
  let version = '1.0.0'
  const server = createServer((request, response) => {
    if (request.url === '/manifest.json') {
      response.writeHead(200, { 'content-type': 'application/json' })
      const manifest = { ...h5Manifest('./index.html', version), id }
      return response.end(JSON.stringify(navigation ? { ...manifest, uiApi: '5', contributions: { pages: manifest.contributions.pages!.map(page => ({ ...page, ...navigation })) } } : manifest))
    }
    if (request.url === '/other-origin.json') {
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(JSON.stringify(h5Manifest('https://example.com/index.html')))
    }
    if (request.url === '/mini/release.json' && mini) {
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(JSON.stringify(mini.release))
    }
    if (request.url === '/mini/artifact.json' && mini) {
      response.writeHead(200, { 'content-type': 'application/json', 'content-length': mini.artifact.length })
      return response.end(mini.artifact)
    }
    response.writeHead(200, { 'content-type': 'text/html' }).end('<h1>sample</h1>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    setVersion(value: string) { version = value },
    setMini(release: unknown, artifact: Buffer) { mini = { release, artifact } },
    close: () => closeTestServer(server),
  }
}

flowTest('custom extension host isolates H5 bridge and MiniApp package boundaries', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-extensions-'))
  const h5 = await h5Server()
  const credential = 'do-not-expose-this-credential'
  const dataDir = join(root, 'state')
  const records: TelemetryRecord[] = []
  const http = extensionHttp(flow, records)
  const core = await startCore({ credential, extensionPublicKey: keys.publicKey, allowLoopbackHttpExtensions: true, dataDir, recordTelemetry: record => { records.push(record) } })
  const auth = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${core.port}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { ...auth, ...core.context.observe.headers() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    const value = await response.json()
    return { response, value }
  }
  const bridge = (origin: string, message: Record<string, unknown>) => request('/api/extensions/sample-h5/bridge', { origin, message: { protocol: 'icode-teams', version: 1, id: 'request-1', ...message } })

  try {
    await http('/api/extensions/install', 'POST', 200, async (assert: Assertions) => {
      const installedH5 = await request('/api/extensions/install', { type: 'h5', source: `${h5.url}/manifest.json` })
      assert.equal(installedH5.response.status, 200)
      assert.equal(installedH5.value.extension.entry, `${h5.url}/index.html`)
      assert.equal(installedH5.value.extension.enabled, true)
      assert.deepEqual(installedH5.value.extension.permissions, ['client.state.read', 'action.invoke', 'navigation.open'])
    })

    await http('/api/extensions/sample-h5/bridge', 'POST', 400, async (assert: Assertions) => { assert.equal((await bridge('https://attacker.example', { method: 'client.state.read', params: {} })).response.status, 400) })
    await http('/api/extensions/sample-h5/bridge', 'POST', 400, async (assert: Assertions) => { assert.equal((await bridge(h5.url, { method: 'credential.read', params: {} })).response.status, 400) })
    await http('/api/extensions/sample-h5/bridge', 'POST', 400, async (assert: Assertions) => { assert.equal((await bridge(h5.url, { method: 'action.invoke', params: { action: 'shell.exec' } })).response.status, 400) })
    await http('/api/extensions/sample-h5/bridge', 'POST', 400, async (assert: Assertions) => { assert.equal((await bridge(h5.url, { method: 'client.state.read', params: { credential: true } })).response.status, 400) })
    await http('/api/extensions/sample-h5/bridge', 'POST', 200, async (assert: Assertions) => {
      const state = await bridge(h5.url, { method: 'client.state.read', params: {} })
      assert.equal(state.response.status, 200)
      assert.equal(JSON.stringify(state.value).includes(credential), false)
      assert.deepEqual(state.value.response.result.components.map((item: { id: string }) => item.id), ['client-core', 'sample-h5'])
    })
    await http('/api/extensions/sample-h5/bridge', 'POST', 200, async (assert: Assertions) => { assert.deepEqual((await bridge(h5.url, { method: 'action.invoke', params: { action: 'sample.echo', input: 'hello' } })).value.response.result, { ok: true, output: 'hello' }) })
    await http('/api/extensions/sample-h5/bridge', 'POST', 200, async (assert: Assertions) => { assert.equal((await bridge(h5.url, { method: 'navigation.open', params: { target: 'agent-workbench' } })).value.response.result.intent, 'agent-workbench') })
    h5.setVersion('1.1.0')
    await http('/api/extensions/sample-h5/check-update', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/sample-h5/check-update', {})).value.update.version, '1.1.0') })
    await http('/api/extensions/sample-h5/update', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/sample-h5/update', {})).value.extension.version, '1.1.0') })
    await http('/api/extensions/install', 'POST', 400, async (assert: Assertions) => { assert.equal((await request('/api/extensions/install', { type: 'h5', source: `${h5.url}/other-origin.json` })).response.status, 400) })

    const miniSource = join(root, 'mini')
    await mkdir(miniSource)
    const miniManifest: ExtensionManifest = {
      id: 'sample-mini', name: 'Sample Mini', version: '1.0.0', publisher: 'Test', type: 'miniapp', hostApi: '3', entry: 'index.html',
      permissions: ['client.state.read'], contributions: { pages: [{ id: 'status', title: 'Status', path: 'index.html' }] },
    }
    await writeFile(join(miniSource, 'manifest.json'), JSON.stringify(miniManifest))
    await writeFile(join(miniSource, 'index.html'), '<h1>mini</h1>')
    const packed = await packMiniApp(miniSource, join(root, 'mini.artifact.json'))
    await http('/api/extensions/install', 'POST', 200, async (assert: Assertions) => {
      const installedMini = await request('/api/extensions/install', { type: 'miniapp', ...packed })
      assert.equal(installedMini.response.status, 200)
      assert.equal(installedMini.value.extension.lifecycle, 'active')
    })
    await http('/api/extensions/sample-mini/content/index.html', 'GET', 200, async (assert: Assertions) => {
      const resource = await fetch(`http://127.0.0.1:${core.port}/api/extensions/sample-mini/content/index.html`, { headers: { ...auth, ...core.context.observe.headers() } })
      assert.equal(resource.status, 200)
      assert.equal(await resource.text(), '<h1>mini</h1>')
    })
    await http('/api/extensions/sample-mini/hide', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/sample-mini/hide', {})).value.extension.lifecycle, 'hidden') })
    await http('/api/extensions/sample-mini/show', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/sample-mini/show', {})).value.extension.lifecycle, 'shown') })
    await http('/api/extensions/sample-mini/disable', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/sample-mini/disable', {})).value.extension.lifecycle, 'unloaded') })
    await http('/api/extensions/sample-mini/enable', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/sample-mini/enable', {})).value.extension.lifecycle, 'active') })
    await http('/api/extensions/sample-mini/bridge', 'POST', 200, async (assert: Assertions) => {
      const miniBridge = await request('/api/extensions/sample-mini/bridge', { origin: 'null', message: { protocol: 'icode-teams', version: 1, id: 'mini-1', method: 'client.state.read', params: {} } })
      assert.equal(miniBridge.response.status, 200)
    })
    await http('/api/extensions/sample-mini/bridge', 'POST', 400, async (assert: Assertions) => { assert.equal((await request('/api/extensions/sample-mini/bridge', { origin: 'null', message: { protocol: 'icode-teams', version: 1, id: 'mini-2', method: 'action.invoke', params: { action: 'sample.echo' } } })).response.status, 400) })
    const remoteArtifact = await readFile(packed.artifactPath)
    h5.setMini({ componentId: 'sample-mini', version: '1.0.0', artifact: 'artifact.json', sha256: packed.sha256, publisher: 'Test', hostApi: '3' }, remoteArtifact)
    await http('/api/extensions/install', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/install', { type: 'miniapp', source: `${h5.url}/mini/release.json` })).response.status, 200) })
    await http('/api/extensions/sample-mini/check-update', 'POST', 200, async (assert: Assertions) => { assert.deepEqual((await request('/api/extensions/sample-mini/check-update', {})).value.update, { available: false }) })

    const maliciousBytes = Buffer.from(JSON.stringify({ manifest: { ...miniManifest, id: 'bad-mini' }, files: { '../outside.html': 'bad', 'index.html': 'ok' } }))
    const maliciousPath = join(root, 'bad.artifact.json')
    await writeFile(maliciousPath, maliciousBytes)
    const maliciousDigest = sha256(maliciousBytes)
    await http('/api/extensions/install', 'POST', 400, async (assert: Assertions) => {
      const malicious = await request('/api/extensions/install', {
        type: 'miniapp', artifactPath: maliciousPath, sha256: maliciousDigest,
        signature: signRelease(keys.privateKey, 'bad-mini', '1.0.0', maliciousDigest),
      })
      assert.equal(malicious.response.status, 400)
      assert.match(malicious.value.error, /package path/)
    })
    await http('/api/extensions/install', 'POST', 400, async (assert: Assertions) => { assert.equal((await request('/api/extensions/install', { type: 'miniapp', ...packed, sha256: '0'.repeat(64) })).response.status, 400) })

    await http('/api/extensions/sample-h5/bridge', 'POST', 200, async (assert: Assertions) => { assert.equal((await bridge(h5.url, { method: 'client.state.read', params: {} })).response.status, 200) })
    await http('/api/extensions', 'GET', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions')).value.extensions.filter((item: { enabled: boolean }) => item.enabled).length, 2) })
  } finally {
    await core.close()
    await h5.close()
    await rm(root, { recursive: true, force: true })
  }
})


flowTest('native bundles require actual platform UI capabilities for installation, re-enable and rollback', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-native-extension-'))
  const artifactFile = join(root, 'bundle.json')
  await packSampleBundle('1.0.0', artifactFile)
  const packed = JSON.parse(await readFile(artifactFile, 'utf8')) as BundleArtifact
  packed.manifest.uiApi = '5'
  packed.manifest.contributions = [{ id: 'sample-tools-page', slot: 'page', title: '工具管理', groupId: 'team', icon: 'appstore', order: 7, when: { team: 'required' } }]
  packed.files[packed.manifest.ui!] = `export const version='1.0.0'; export const uiApi='5'; export default function(ctx, config) { for (const item of ${JSON.stringify(packed.manifest.contributions)}) ctx.on('dispose', config.register(item)); } export function mount() {}`
  const directory = join(root, 'bundle')
  await mkdir(directory)
  await writeFile(join(directory, 'manifest.json'), JSON.stringify(packed.manifest))
  await Promise.all(Object.entries(packed.files).map(([file, source]) => writeFile(join(directory, file), source)))
  const dataDir = join(root, 'state')
  const supported = Object.fromEntries(uiApiHostComponentIds.map(id => [id, ['2', '3', '4', '5']]))
  const records: TelemetryRecord[] = []
  const http = extensionHttp(flow, records)
  const core = await startCore({ credential: 'native-test', dataDir, recordTelemetry: record => { records.push(record) } })
  const call = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${core.port}${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer native-test', 'content-type': 'application/json', ...core.context.observe.headers() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { response, value: await response.json() }
  }
  try {
    await http('/api/extensions/install', 'POST', 400, async (assert: Assertions) => { assert.equal((await call('/api/extensions/install', { type: 'native', manifest: packed.manifest, artifactPath: directory })).response.status, 400) })
    await http('/api/bundles/apply', 'POST', 400, async (assert: Assertions) => { assert.match((await call('/api/bundles/apply', { manifest: { ...packed.manifest, uiApi: '4' }, artifactPath: directory })).value.error, /UI API 5/) })
    await http('/api/bundles/apply', 'POST', 400, async (assert: Assertions) => { assert.match((await call('/api/bundles/apply', { manifest: packed.manifest, artifactPath: directory })).value.error, /ENOENT.*platform-components\.json/) })
    for (const host of uiApiHostComponentIds) {
      await installClientPlatformFixture(dataDir, {}, { ...supported, [host]: undefined })
      await http('/api/bundles/apply', 'POST', 400, async (assert: Assertions) => {
        assert.match((await call('/api/bundles/apply', { manifest: packed.manifest, artifactPath: directory })).value.error, new RegExp(`${host}@2.0.0 does not declare support`))
      })
    }
    await installClientPlatformFixture(dataDir, {}, supported)
    const ui = (await readPlatformInventory(dataDir)).components.find(item => item.componentId === 'client-ui')!
    const uiFile = join(dataDir, 'platform-artifacts', ui.componentId, ui.sha256, 'ui/app.js')
    await writeFile(uiFile, 'tampered')
    await http('/api/bundles/apply', 'POST', 400, async (assert: Assertions) => { assert.match((await call('/api/bundles/apply', { manifest: packed.manifest, artifactPath: directory })).value.error, /platform component/) })
    await writeFile(uiFile, 'export {};')
    await http('/api/bundles/apply', 'POST', 200, async (assert: Assertions) => { assert.equal((await call('/api/bundles/apply', { manifest: packed.manifest, artifactPath: directory })).response.status, 200) })
    await http('/api/bundles/contributions', 'GET', 200, async (assert: Assertions) => {
      const declared = (await call('/api/bundles/contributions')).value.bundles[0]
      assert.equal(declared.uiApi, '5')
      assert.deepEqual(declared.contributions, packed.manifest.contributions)
      assert.match(declared.module, /&d=[a-f0-9]{64}$/)
      assert.doesNotMatch(declared.module, /&r=/)
      const asset = await fetch(`http://127.0.0.1:${core.port}${declared.module}`, { headers: { authorization: 'Bearer native-test' } })
      assert.equal(asset.status, 200)
      assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    })
    await http('/api/extensions', 'GET', 200, async (assert: Assertions) => {
      const listed = await call('/api/extensions')
      assert.equal(listed.value.extensions[0].extensionType, 'native')
      assert.equal(listed.value.extensions[0].enabled, true)
      assert.equal(listed.value.extensions[0].uiApi, '5')
      assert.deepEqual(listed.value.extensions[0].contributions.pages, [{ id: 'sample-tools-page', title: '工具管理', groupId: 'team', icon: 'appstore', order: 7, when: { team: 'required' } }])
    })
    await http('/api/extensions/sample-tool-management/disable', 'POST', 200, async (assert: Assertions) => { assert.equal((await call('/api/extensions/sample-tool-management/disable', {})).value.extension.enabled, false) })
    await installClientPlatformFixture(dataDir, {}, { ...supported, 'client-ui': ['2', '3', '4'] })
    const disabledInventory = await readFile(join(dataDir, 'native-inventory.json'), 'utf8')
    await http('/api/extensions/sample-tool-management/enable', 'POST', 400, async (assert: Assertions) => {
      assert.match((await call('/api/extensions/sample-tool-management/enable', {})).value.error, /client-ui@2.0.0 does not declare support/)
      assert.equal(await readFile(join(dataDir, 'native-inventory.json'), 'utf8'), disabledInventory)
    })
    await installClientPlatformFixture(dataDir, {}, supported)
    await http('/api/extensions/sample-tool-management/enable', 'POST', 200, async (assert: Assertions) => { assert.equal((await call('/api/extensions/sample-tool-management/enable', {})).value.extension.enabled, true) })
    await http('/api/bundles/sample-tool-management/call', 'POST', 200, async (assert: Assertions) => { assert.equal((await call('/api/bundles/sample-tool-management/call', { tool: 'Codex' })).value.result.managed, true) })
    const legacyFile = join(root, 'legacy.json')
    await packSampleBundle('1.1.0', legacyFile)
    const legacy = JSON.parse(await readFile(legacyFile, 'utf8')) as BundleArtifact
    const legacyDirectory = join(root, 'legacy')
    await mkdir(legacyDirectory)
    await writeFile(join(legacyDirectory, 'manifest.json'), JSON.stringify(legacy.manifest))
    await Promise.all(Object.entries(legacy.files).map(([file, source]) => writeFile(join(legacyDirectory, file), source)))
    await installClientPlatformFixture(dataDir)
    await http('/api/bundles/apply', 'POST', 200, async (assert: Assertions) => { assert.equal((await call('/api/bundles/apply', { manifest: legacy.manifest, artifactPath: legacyDirectory })).value.component.version, '1.1.0') })
    const legacyInventory = await readFile(join(dataDir, 'native-inventory.json'), 'utf8')
    await http('/api/bundles/sample-tool-management/rollback', 'POST', 400, async (assert: Assertions) => {
      assert.match((await call('/api/bundles/sample-tool-management/rollback', {})).value.error, /does not declare support/)
      assert.equal(await readFile(join(dataDir, 'native-inventory.json'), 'utf8'), legacyInventory)
    })
    await http('/api/bundles/sample-tool-management/call', 'POST', 200, async (assert: Assertions) => { assert.equal((await call('/api/bundles/sample-tool-management/call', { tool: 'Codex' })).value.result.managed, true) })
    await installClientPlatformFixture(dataDir, {}, supported)
    await http('/api/bundles/sample-tool-management/rollback', 'POST', 200, async (assert: Assertions) => { assert.equal((await call('/api/bundles/sample-tool-management/rollback', {})).value.component.version, '1.0.0') })
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('production policy rejects loopback HTTP H5 sources', { category: 'business' }, async flow => {
  const h5 = await h5Server()
  const dataDir = await mkdtemp(join(tmpdir(), 'icode-extension-policy-'))
  const records: TelemetryRecord[] = []
  const http = extensionHttp(flow, records)
  const core = await startCore({ credential: 'production-test', allowLoopbackHttpExtensions: false, dataDir, recordTelemetry: record => { records.push(record) } })
  try {
    await http('/api/extensions/install', 'POST', 400, async (assert: Assertions) => {
      const response = await fetch(`http://127.0.0.1:${core.port}/api/extensions/install`, {
        method: 'POST', headers: { authorization: 'Bearer production-test', 'content-type': 'application/json', ...core.context.observe.headers() }, body: JSON.stringify({ type: 'h5', source: `${h5.url}/manifest.json` }),
      })
      assert.equal(response.status, 400)
      assert.match(await response.text(), /HTTPS/)
    })
  } finally {
    await core.close()
    await h5.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})

flowTest('H5 and MiniApp inventory survives a Core restart', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-extension-restart-'))
  const h5Navigation: PageNavigation = { groupId: 'team', icon: 'insights', order: 4, when: { team: 'required' } }
  const miniNavigation: PageNavigation = { groupId: 'shared', icon: 'subscriptions', order: 2, when: { device: 'local' } }
  const h5 = await h5Server('sample-h5', h5Navigation)
  const miniSource = join(root, 'mini')
  await mkdir(miniSource)
  await writeFile(join(miniSource, 'manifest.json'), JSON.stringify({
    id: 'restart-mini', name: 'Restart Mini', version: '1.0.0', publisher: 'Test', type: 'miniapp', hostApi: '3', uiApi: '5', entry: 'index.html',
    permissions: ['client.state.read'], contributions: { pages: [{ id: 'restart', title: 'Restart', path: 'index.html', ...miniNavigation }] },
  }))
  await writeFile(join(miniSource, 'index.html'), '<h1>restart</h1>')
  const packed = await packMiniApp(miniSource, join(root, 'mini.json'))
  const records: TelemetryRecord[] = []
  const http = extensionHttp(flow, records)
  const restore = bindObservedOperation(flow, () => records, { name: 'core.extensions.restore', componentId: 'client-core', terminal: 'ok', checkpoints: {
    inventory: { event: 'core.extensions.restored', attributes: { installed: 2, invalidRecords: 1 } },
  } })
  const invoke = async (port: number, path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer restart-test', 'content-type': 'application/json', ...core.context.observe.headers() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  let core = await startCore({ credential: 'restart-test', extensionPublicKey: keys.publicKey, dataDir: root, allowLoopbackHttpExtensions: true, recordTelemetry: record => { records.push(record) } })
  let log = ''
  try {
    await http('/api/extensions/install', 'POST', 200, async (assert: Assertions) => { assert.equal((await invoke(core.port, '/api/extensions/install', { type: 'h5', source: `${h5.url}/manifest.json` })).status, 200) })
    await http('/api/extensions/install', 'POST', 200, async (assert: Assertions) => { assert.equal((await invoke(core.port, '/api/extensions/install', { type: 'miniapp', ...packed })).status, 200) })
    await http('/api/extensions/sample-h5/disable', 'POST', 200, async (assert: Assertions) => { assert.equal((await invoke(core.port, '/api/extensions/sample-h5/disable', {})).status, 200) })
    await core.close()
    const inventoryFile = join(root, 'extensions/inventory.json')
    const inventory = JSON.parse(await readFile(inventoryFile, 'utf8'))
    inventory.push({ manifest: { id: 'corrupt-extension' } })
    await writeFile(inventoryFile, JSON.stringify(inventory))
    core = await restore.run(() => startCore({ credential: 'restart-test', extensionPublicKey: keys.publicKey, dataDir: root, allowLoopbackHttpExtensions: true, recordTelemetry: record => { records.push(record) } }))
    await http('/api/extensions', 'GET', 200, async (assert: Assertions) => {
      const list = await (await invoke(core.port, '/api/extensions')).json()
      assert.deepEqual(list.extensions.map((item: { id: string, enabled: boolean }) => [item.id, item.enabled]), [['restart-mini', true], ['sample-h5', false]])
      assert.deepEqual(list.extensions.map((item: { uiApi?: string }) => item.uiApi), ['5', '5'])
      assert.deepEqual(list.extensions[0].contributions.pages, [{ id: 'restart', title: 'Restart', path: 'index.html', ...miniNavigation }])
      assert.deepEqual(list.extensions[1].contributions.pages, [{ id: 'dashboard', title: 'Dashboard', ...h5Navigation }])
    })
    await http('/api/extensions/restart-mini/content/index.html', 'GET', 200, async (assert: Assertions) => { assert.equal((await invoke(core.port, '/api/extensions/restart-mini/content/index.html')).status, 200) })
  } finally {
    await core.close()
    await h5.close()
    try { log = await readFile(join(root, 'logs/client-core/current.jsonl'), 'utf8') }
    finally { await rm(root, { recursive: true, force: true }) }
  }
  await restore.checkpoint('inventory', (assert: Assertions) => { assert.match(log, /extension\.restore\.skipped/) })
})


flowTest('committed H5 and MiniApp samples are loadable from the demo source', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-extension-samples-'))
  const source = await startCustomExtensionSampleSource({ privateKey: keys.privateKey, dataDir: root })
  const dataDir = join(root, 'core')
  const records: TelemetryRecord[] = []
  const http = extensionHttp(flow, records)
  const core = await startCore({ credential: 'sample-test', extensionPublicKey: keys.publicKey, allowLoopbackHttpExtensions: true, dataDir, recordTelemetry: record => { records.push(record) } })
  const install = (body: unknown) => fetch(`http://127.0.0.1:${core.port}/api/extensions/install`, {
    method: 'POST', headers: { authorization: 'Bearer sample-test', 'content-type': 'application/json', ...core.context.observe.headers() }, body: JSON.stringify(body),
  })
  try {
    await http('/api/extensions/install', 'POST', 200, async (assert: Assertions) => { assert.equal((await install({ type: 'h5', source: source.h5Source })).status, 200) })
    await http('/api/extensions/install', 'POST', 200, async (assert: Assertions) => { assert.equal((await install({ type: 'miniapp', source: source.miniAppSource })).status, 200) })
  } finally {
    await core.close()
    await source.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('extension inventory publishes only durable changes and recovers after a failed write', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-extension-commit-'))
  const source = await h5Server()
  const sibling = await h5Server('sibling-h5')
  const credential = 'extension-commit-test'
  const records: TelemetryRecord[] = []
  const http = extensionHttp(flow, records)
  let core = await startCore({ credential, dataDir: root, allowLoopbackHttpExtensions: true, recordTelemetry: record => { records.push(record) } })
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${core.port}${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json', ...core.context.observe.headers() },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { status: response.status, body: await response.json() }
  }
  const inventory = join(root, 'extensions', 'inventory.json')
  const temporary = `${inventory}.tmp-${process.pid}`
  try {
    await mkdir(temporary, { recursive: true })
    await http('/api/extensions/install', 'POST', 400, async (assert: Assertions) => {
      const rejected = await request('/api/extensions/install', { type: 'h5', source: `${source.url}/manifest.json` })
      assert.equal(rejected.status, 400)
      assert.match(rejected.body.error, /EISDIR/)
    })
    await http('/api/extensions', 'GET', 200, async (assert: Assertions) => { assert.deepEqual((await request('/api/extensions')).body.extensions, [], 'failed install must not appear in memory') })
    await rm(temporary, { recursive: true })
    await http('/api/extensions/install', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/install', { type: 'h5', source: `${source.url}/manifest.json` })).status, 200) })
    const before = await readFile(inventory, 'utf8')
    await mkdir(temporary)
    await http('/api/extensions/sample-h5/disable', 'POST', 400, async (assert: Assertions) => {
      assert.equal((await request('/api/extensions/sample-h5/disable', {})).status, 400)
      assert.equal(await readFile(inventory, 'utf8'), before)
    })
    await http('/api/extensions', 'GET', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions')).body.extensions[0].enabled, true) })
    source.setVersion('2.0.0')
    await http('/api/extensions/sample-h5/update', 'POST', 400, async (assert: Assertions) => {
      assert.equal((await request('/api/extensions/sample-h5/update', {})).status, 400)
      assert.equal(await readFile(inventory, 'utf8'), before)
    })
    await http('/api/extensions', 'GET', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions')).body.extensions[0].version, '1.0.0') })
    await rm(temporary, { recursive: true })
    const bindCommit = (path: string) => bindObservedOperation(flow, () => records, { name: 'core.extension', componentId: 'client-core', terminal: 'ok', checkpoints: {
      committed: { event: 'http.request.result', attributes: { 'http.request.method': 'POST', 'url.path': path, 'http.response.status_code': 200, outcome: 'ok' } },
    } })
    const update = bindCommit('/api/extensions/sample-h5/update')
    const install = bindCommit('/api/extensions/install')
    const updating = update.run(() => request('/api/extensions/sample-h5/update', {}))
    const installing = install.run(() => request('/api/extensions/install', { type: 'h5', source: `${sibling.url}/manifest.json` }))
    const committed = await Promise.all([updating, installing])
    await update.checkpoint('committed', (assert: Assertions) => { assert.equal(committed[0].status, 200) })
    await install.checkpoint('committed', async (assert: Assertions) => {
      assert.ok(committed.every(result => result.status === 200))
      assert.deepEqual(JSON.parse(await readFile(inventory, 'utf8')).map((item: { manifest: { id: string } }) => item.manifest.id).sort(), ['sample-h5', 'sibling-h5'])
    })
    await http('/api/extensions/sample-h5/disable', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/sample-h5/disable', {})).status, 200) })
    await core.close()
    core = await startCore({ credential, dataDir: root, allowLoopbackHttpExtensions: true, recordTelemetry: record => { records.push(record) } })
    await http('/api/extensions', 'GET', 200, async (assert: Assertions) => {
      const restored = (await request('/api/extensions')).body.extensions[0]
      assert.equal(restored.version, '2.0.0')
      assert.equal(restored.enabled, false)
    })
    await http('/api/extensions/sample-h5/enable', 'POST', 200, async (assert: Assertions) => { assert.equal((await request('/api/extensions/sample-h5/enable', {})).status, 200) })
  } finally {
    await core.close()
    await source.close()
    await sibling.close()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('managed plugin retirement disables a verified Native plugin and retains its data across Core restart', { category: 'business', timeout: 20_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-native-retirement-')), records: TelemetryRecord[] = []
  const packed = await packSampleBundle('1.0.0', join(root, 'release.json')), bytes = Buffer.from(JSON.stringify(packed))
  const dataDir = join(root, 'state'), requestId = '1'.repeat(64), candidateId = '2'.repeat(64)
  let authorized = false, issued = false, capable = false, reportedDisabled = false, reportedError: string | undefined
  let lastComponents: Array<{ id: string; installation?: { enabled?: boolean } }> = []
  const source = createServer(async (request, response) => {
    if (request.url === '/artifact') { response.end(bytes); return }
    if (request.url !== '/api/node/heartbeat') { response.writeHead(404).end(); return }
    let text = ''; for await (const chunk of request) text += chunk
    const body = JSON.parse(text)
    if (Array.isArray(body.components)) lastComponents = body.components
    const installed = lastComponents.find((item: { id: string }) => item.id === packed.manifest.id)
    capable ||= body.pluginRetirement === true
    reportedDisabled ||= installed?.installation?.enabled === false
    reportedError = body.pluginRetirementReports?.find((item: { requestId: string }) => item.requestId === requestId)?.error
    response.setHeader('content-type', 'application/json')
    const deliver = authorized && !issued && installed?.installation?.enabled
    if (deliver) issued = true
    response.end(JSON.stringify({ desired: [], operations: [], ...(deliver ? { pluginRetirements: [{ requestId, candidateId,
      retirements: [{ componentId: packed.manifest.id, host: 'core', action: 'disable', reason: 'Product retirement; retain data.' }],
      installations: { [packed.manifest.id]: installed.installation } }] } : {}) }))
  })
  await new Promise<void>(resolve => source.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(source.address() as { port: number }).port}`
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  const request = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${core!.port}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer retirement-local', 'content-type': 'application/json', ...core!.context.observe.headers() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, value: await response.json() }
  }
  const observed = bindObservedOperation(flow, () => records, { name: 'client.plugin.retirement', componentId: 'client-core', terminal: 'ok', checkpoints: {
    retired: { event: 'client.plugin.retired', attributes: { 'target.componentId': packed.manifest.id, data: 'retained' } },
  } })
  await observed.checkpoint('retired', (assert: Assertions) => observed.run(async () => {
    try {
      core = await startCore({ credential: 'retirement-local', dataDir, recordTelemetry: record => records.push(record) })
      const installed = await request('/api/bundles/release', { componentId: packed.manifest.id, version: packed.manifest.version,
        hostApi: packed.manifest.hostApi, uiApi: packed.manifest.uiApi, artifact: `${origin}/artifact`, sha256: sha256(bytes), publisher: 'test' })
      assert.equal(installed.status, 200)
      const before = installed.value.component.installation
      assert.equal(before.enabled, true)
      const dataFile = join(dataDir, 'plugins', packed.manifest.id, 'data', 'user-state.json')
      await mkdir(join(dataFile, '..'), { recursive: true })
      await writeFile(dataFile, '{"retained":"user-data"}')
      await core.close(); core = undefined
      authorized = true
      const managed = { credential: 'retirement-local', dataDir, supervised: true, controlUrl: origin, nodeId: 'retirement-client', nodeCredential: 'retirement-node', heartbeatMs: 20,
        recordTelemetry: (record: TelemetryRecord) => { records.push(record) } }
      core = await startCore(managed)
      daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'retirement-local', dataDir, serverUrl: origin, nodeId: 'retirement-client', nodeCredential: 'retirement-node', heartbeatMs: 20 })
      const deadline = Date.now() + 5_000
      while (!reportedDisabled && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(capable, true)
      assert.equal(reportedDisabled, true)
      assert.equal(reportedError, undefined)
      const actual = (await request('/api/components')).value.components.find((item: { id: string }) => item.id === packed.manifest.id)
      assert.deepEqual(actual.installation, { ...before, enabled: false })
      assert.equal(await readFile(dataFile, 'utf8'), '{"retained":"user-data"}')
      assert.equal((await request('/api/bundles/contributions')).value.bundles.some((item: { id: string }) => item.id === packed.manifest.id), false)
      await daemon.close({ preserveCore: true }); daemon = undefined
      await core.close(); core = undefined
      core = await startCore(managed)
      daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'retirement-local', dataDir, serverUrl: origin, nodeId: 'retirement-client', nodeCredential: 'retirement-node', heartbeatMs: 20 })
      const restored = (await request('/api/components')).value.components.find((item: { id: string }) => item.id === packed.manifest.id)
      assert.deepEqual(restored.installation, { ...before, enabled: false })
      assert.equal(await readFile(dataFile, 'utf8'), '{"retained":"user-data"}')
    } finally {
      await daemon?.close({ preserveCore: true })
      await core?.close()
      await closeTestServer(source)
      await rm(root, { recursive: true, force: true })
    }
  }))
})

for (const allUnavailable of [false, true]) flowTest(`${allUnavailable ? 'all' : 'some'} unavailable business plugins leave base management usable independently of business availability`, { category: 'business', timeout: 20_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-compatibility-isolation-')), dataDir = join(root, 'state')
  const artifacts = new Map<string, Buffer>()
  const records: TelemetryRecord[] = [], headers = { authorization: 'Bearer local', 'content-type': 'application/json' }
  const envKeys = ['ICODE_INSTALL_ROOT', 'ICODE_DATA_DIR', 'ICODE_COMPONENT_VERSION']
  const before = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
  let core: Awaited<ReturnType<typeof startCore>> | undefined, daemon: Awaited<ReturnType<typeof startDaemon>> | undefined, retire = false, retired = false
  let serviceVersion: string | undefined
  let lastComponents: Array<{ id: string; installation?: { enabled?: boolean } }> = []
  const control = createServer(async (req, res) => {
    if (req.url?.startsWith('/plugins/')) { res.end(artifacts.get(req.url)); return }
    if (req.url !== '/api/node/heartbeat') { res.setHeader('content-type', 'application/json'); res.end('{}'); return }
    let text = ''; for await (const chunk of req) text += chunk
    const body = JSON.parse(text)
    if (Array.isArray(body.components)) lastComponents = body.components
    retired ||= ['broken', 'dependent'].every(id => lastComponents.find((c: { id: string }) => c.id === id)?.installation?.enabled === false)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ operations: [], serviceInstallations: serviceVersion ? { 'removed-server': { version: serviceVersion, digest: 'a'.repeat(64), artifactSha256: 'a'.repeat(64), enabled: true } } : {}, desired: [], ...(retire && !retired ? { pluginRetirements: [{ requestId: '1'.repeat(64), candidateId: '2'.repeat(64),
      retirements: ['broken', 'dependent'].map(componentId => ({ componentId, host: 'core', action: 'disable', reason: 'Retired test business; retain data.' })),
      installations: Object.fromEntries(lastComponents.filter((c: { id: string }) => ['broken', 'dependent'].includes(c.id)).map((c: { id: string; installation?: unknown }) => [c.id, c.installation])),
    }] } : {}) }))
  })
  await new Promise<void>(resolve => control.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(control.address() as { port: number }).port}`
  const request = async (path: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${core!.port}${path}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { ...headers, ...core!.context.observe.headers() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: res.status, value: await res.json() }
  }
  const waitFor = async (ready: () => Promise<boolean>) => {
    const end = Date.now() + 8000
    while (!await ready()) { if (Date.now() >= end) throw new Error(`client did not reach the expected compatibility/update state: ${JSON.stringify({ management: (await request('/api/diagnostics/snapshot')).value.management, updates: (await request('/api/updates')).value })}`); await new Promise(resolve => setTimeout(resolve, 20)) }
  }
  const http = extensionHttp(flow, records)
  try {
    await installClientPlatformFixture(dataDir)
    const initialBundles = []
    for (const id of ['broken', 'dependent', ...allUnavailable ? [] : ['independent']]) {
      const manifest = { id, version: '1.0.0', hostApi: '4', pluginScope: { layer: 'business' as const, id: 'isolation' }, business: 'business.mjs', contract: 'contract.mjs',
        dependencies: id === 'broken' ? [{ componentId: 'removed-server', range: '>=1.0.0 <2.0.0-0', host: 'service' as const }]
          : id === 'dependent' ? [{ componentId: 'broken', range: '>=1.0.0 <2.0.0-0' }] : [] }
      const artifactPath = join(root, id); await mkdir(artifactPath)
      await writeFile(join(artifactPath, 'manifest.json'), JSON.stringify(manifest))
      await writeFile(join(artifactPath, 'business.mjs'), `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:()=>({ok:true})})`)
      await writeFile(join(artifactPath, 'contract.mjs'), 'export {}')
      const artifact = Buffer.from(JSON.stringify({ manifest, files: { 'business.mjs': await readFile(join(artifactPath, 'business.mjs'), 'utf8'), 'contract.mjs': 'export {}' } }))
      artifacts.set(`/plugins/${id}`, artifact)
      initialBundles.push({ componentId: id, version: manifest.version, hostApi: manifest.hostApi, dependencies: manifest.dependencies, sha256: sha256(artifact), artifact: `${origin}/plugins/${id}`, publisher: 'test' })
    }
    const userData = join(dataDir, 'plugins', 'broken', 'data', 'user.json')
    await mkdir(join(userData, '..'), { recursive: true }); await writeFile(userData, '{"retained":true}')
    core = await startCore({ credential: 'local', dataDir, recordTelemetry: record => records.push(record) })
    for (const release of initialBundles) await http('/api/bundles/release', 'POST', 200, async (assert: Assertions) => {
      assert.equal((await request('/api/bundles/release', release)).status, 200)
    })
    await core.close(); core = undefined
    Object.assign(process.env, { ICODE_INSTALL_ROOT: root, ICODE_DATA_DIR: dataDir, ICODE_COMPONENT_VERSION: '2.0.0' })
    core = await startCore({ credential: 'local', dataDir, supervised: true, controlUrl: origin, nodeId: 'isolation-client', nodeCredential: 'node', heartbeatMs: 20, recordTelemetry: record => records.push(record) })
    daemon = await startDaemon({ port: 0, corePort: core.port, credential: 'local', dataDir, serverUrl: origin, nodeId: 'isolation-client', nodeCredential: 'node', heartbeatMs: 20 })
    await waitFor(async () => (await request('/api/diagnostics/snapshot')).value.management?.connected === true
      && (await request('/api/components')).value.components.find((c: { id: string }) => c.id === 'broken')?.health === 'critical')
    for (const id of ['broken', 'dependent']) await http(`/api/bundles/${id}/call`, 'POST', 503, async (assert: Assertions) => {
      const value = await request(`/api/bundles/${id}/call`, {})
      assert.equal(value.status, 503); assert.match(value.value.error, /removed-server/)
      assert.equal(value.value.code, undefined, 'confirmed missing dependencies must not remain startup-pending')
    })
    if (!allUnavailable) await http('/api/bundles/independent/call', 'POST', 200, async (assert: Assertions) => {
      assert.deepEqual(await request('/api/bundles/independent/call', {}), { status: 200, value: { result: { ok: true } } })
    })
    for (const path of ['/api/extensions', '/api/bundles/contributions', '/api/updates']) await http(path, 'GET', 200, async (assert: Assertions) => {
      assert.equal((await request(path)).status, 200)
    })
    if (!allUnavailable) {
      serviceVersion = '1.0.0'
      await waitFor(async () => (await request('/api/components')).value.components.find((c: { id: string }) => c.id === 'dependent')?.health === 'healthy')
      await http('/api/bundles/dependent/call', 'POST', 200, async (assert: Assertions) => {
        assert.equal((await request('/api/bundles/dependent/call', {})).status, 200)
      })
      serviceVersion = '2.0.0'
      await waitFor(async () => (await request('/api/components')).value.components.find((c: { id: string }) => c.id === 'dependent')?.health === 'critical')
      await http('/api/bundles/dependent/call', 'POST', 503, async (assert: Assertions) => {
        assert.equal((await request('/api/bundles/dependent/call', {})).status, 503)
      })
    }
    await http('/api/components', 'GET', 200, async (assert: Assertions) => {
      const value = await request('/api/components')
      assert.equal(value.status, 200)
      assert.ok(['broken', 'dependent'].every(id => value.value.components.find((c: { id: string }) => c.id === id).health === 'critical'))
    })
    await http('/api/install/readiness', 'GET', 200, async (assert: Assertions) => {
      const readiness = await request('/api/install/readiness')
      assert.equal(readiness.status, 200)
      assert.equal(readiness.value.components.find((c: { id: string }) => c.id === 'client-core').health, 'healthy')
    })
    if (allUnavailable) {
      retire = true
      await waitFor(async () => retired)
    } else for (const id of ['dependent', 'broken']) await http(`/api/extensions/${id}/disable`, 'POST', 200, async (assert: Assertions) => {
      assert.equal((await request(`/api/extensions/${id}/disable`, {})).status, 200)
    })
    await http('/api/components', 'GET', 200, async (assert: Assertions) => {
      const value = await request('/api/components')
      assert.ok(['broken', 'dependent'].every(id => value.value.components.find((c: { id: string }) => c.id === id).installation.enabled === false))
      assert.equal(await readFile(userData, 'utf8'), '{"retained":true}')
      if (allUnavailable) assert.ok(records.some(r => r.name === 'client.plugin.retired' && r.attributes?.['target.componentId'] === 'broken'))
    })
  } finally {
    await daemon?.close({ preserveCore: true })
    await core?.close(); await closeTestServer(control)
    for (const key of envKeys) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key] }
    await rm(root, { recursive: true, force: true })
  }
})
