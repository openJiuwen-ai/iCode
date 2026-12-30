// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import type { PreparedBundleRelease } from '../../../shared/installation-contracts/bundle-installation.js'
import type { DesiredComponent } from '../../../shared/installation-contracts/platform-update-state.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import { clientPlatformFiles, clientPlatformIds, type ClientPlatformId } from '../../../../engineering/release/contracts/client-platform.js'
import { stagePlatformComponent, writePlatformInventory, readPlatformUiHostCapabilities } from '../../../client/installation/src/platform-component-store.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createClientInstallationServices } from '../../../client/plugins/src/installation-services.js'
import { createServerInstallationServices } from '../../../../operations/applications/deployment/service/src/installation-services.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { observedOperation, bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createServer } from 'node:http'
import oldAccount from '../../fixtures/plugin-host/official-inventory-901dd58/account-access.js'
import oldGroups from '../../fixtures/plugin-host/official-inventory-901dd58/team-groups.js'
import baselineAccount from '../../fixtures/plugin-host/official-inventory-9bd0cfc/account-access.js'
import baselineGroups from '../../fixtures/plugin-host/official-inventory-9bd0cfc/team-groups.js'
import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { packAccountAccess } from '../../../../business/foundation/account-access/src/client/pack.js'
import { packTeamGroups } from '../../../../business/foundation/team-groups/src/client/pack.js'
import { packAuthManagement } from '../../../../business/foundation/auth-management/pack.js'
import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../client/plugins/src/bundle-host.js'
import { ServerBundleHost } from '../../../service/business-host/src/host/host.js'
import type { FeatureBundleManifest, PluginScope } from '../../../shared/plugin-contracts/declarations.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { derivePluginHostContracts } from '../../../../engineering/release/contracts/client-host-contracts.js'
import { waitForTraceOperation } from '../../../../engineering/testing/trace.js'
import { closeTestServer } from '../../../../engineering/testing/http-server.js'

const business = (id = 'owner'): PluginScope => ({ layer: 'business', id })
const platform: PluginScope = { layer: 'platform', id: 'shared' }

for (const side of ['client', 'server'] as const) flowTest(`${side} Worker calls enforce declared compatibility ranges and platform/business boundaries before target side effects`, { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-dependency-host-'))
  const ctx = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: `dependency-${side}`, emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  const client = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
  const server = new ServerBundleHost(ctx, createServerInstallationServices(join(root, 'service')), createPluginIsolationObservation)
  await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored', attributes: { installed: 0, active: 0 } }, async (assert: Assertions) => { await client.restore(); assert.equal(client.loaded.size, 0) })
  const installed: string[] = []
  const install = async (id: string, pluginScope: PluginScope | undefined, targets: string[] = [], version = '1.0.0', after?: (assert: Assertions) => void) => {
    const dependencies = targets.map(componentId => ({ componentId, range: ">=1.0.0 <2.0.0-0" }))
    const code = `import {appendFile,access} from 'node:fs/promises'; export const version=${JSON.stringify(version)};
      export default ctx => { ctx.effect(() => async () => { await appendFile(${JSON.stringify(join(root, 'disposals'))}, ${JSON.stringify(id + '@' + version + '\n')}) });
        ctx.provide(${JSON.stringify(id)}, {version, health:()=>true,
          authorize:async ({input})=>{if(input?.blockFile){await appendFile(${JSON.stringify(join(root, 'authorizing'))},'entered');for(;;){try{await access(input.blockFile);break}catch(error){if(error.code!=='ENOENT')throw error;await new Promise(resolve=>setTimeout(resolve,2))}}}return {subject:'owner'}},
          call:async (input, ${side === 'client' ? 'call' : 'principal, call'})=>{
            if(input.target)return call(input.target,input.input||{});
            await appendFile(${JSON.stringify(join(root, 'calls'))},${JSON.stringify(id + '@' + version + '\n')});return {id:${JSON.stringify(id)},version${side === 'server' ? ',subject:principal.subject' : ''}}}
        }); }`
    const files = { 'business.mjs': code, 'contract.mjs': 'export {}' }
    if (side === 'client') {
      const manifest: FeatureBundleManifest = { id, version, hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', dependencies, ...(pluginScope ? { pluginScope } : {}) }
      const directory = join(root, 'sources', id, version)
      await mkdir(directory, { recursive: true })
      for (const [name, contents] of Object.entries(files)) await writeFile(join(directory, name), contents)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
      await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: id, terminal: 'ok', attributes: { version } }, async (assert: Assertions) => { assert.equal((await client.apply(manifest, directory)).version, version); after?.(assert) })
    } else {
      const bytes = Buffer.from(JSON.stringify({ componentId: id, version, featureId: id, hostApi: 'server-v2', entry: 'business.mjs', contract: 'contract.mjs', dependencies, ...(pluginScope ? { pluginScope } : {}), files }))
      await observedOperation(flow, () => records, { name: 'service.plugin.apply', componentId: id, terminal: 'ok', attributes: { version } }, async (assert: Assertions) => { assert.equal((await server.apply({ componentId: id, version, hostApi: 'server-v2', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'owner', dependencies }, bytes)).version, version); after?.(assert) })
    }
    installed.push(id + '@' + version)
  }
  const call = (id: string, input: unknown) => side === 'client' ? client.call(id, input) : server.callBusiness('authority', id, input, 'owner-credential')
  const calls = async () => (await readFile(join(root, 'calls'), 'utf8')).trim().split('\n')
  const spanName = side === 'client' ? 'plugin.dependency.call' : 'service.plugin-dependency.call'
  const components = () => side === 'client' ? client.components() : server.components()
  const observedCall = async (caller: string, target: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>, expectedAction?: string) => {
    const name = side === 'client' ? 'plugin.call' : 'service.business.call'
    const operation = bindObservedOperation(flow, () => records, { name, componentId: caller, terminal, checkpoints: {
      result: { event: terminal === 'ok' ? 'operation.completed' : 'operation.failed', attributes: { name } },
    } })
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      await body(assert)
      const dependency = await waitForTraceOperation(() => operation.records().filter(record => record.attributes?.['dependency.target'] === target), { name: spanName, componentId: caller, status: terminal })
      const parent = await waitForTraceOperation(operation.records, { name, componentId: caller, status: terminal })
      assert.equal(dependency.parentSpanId, parent.spanId)
      assert.equal(dependency.version, '1.0.0')
      if (expectedAction) {
        assert.equal(dependency.attributes?.action, expectedAction)
        if (expectedAction === 'work.bootstrap.create') assert.equal(parent.attributes?.['request.id'], '05ae219f-26b4-4edc-87ed-455a8808cabc')
        else assert.equal(parent.attributes?.['request.id'], undefined)
        assert.doesNotMatch(JSON.stringify(parent.attributes), /private-content/)
        assert.doesNotMatch(JSON.stringify(dependency.attributes), /private-content/)
      }
      if (caller === 'owner' && target === 'other-owner') assert.match(dependency.error!.message, /ownership boundary/)
    }))
  }
  try {
    if (side === 'server') await install('authority', platform)
    await install('shared', platform)
    await install('same-owner', business())
    await install('other-owner', business('other'))
    await install('missing-scope', undefined)
    await install('owner', business(), ['shared', 'same-owner', 'other-owner', 'missing-scope', 'absent'])
    await install('platform-caller', platform, ['same-owner'])
    await install('undeclared', business())
    await install('version-caller', business(), ['shared'], '1.0.0', (assert: Assertions) => { assert.equal(components().find(item => item.id === 'version-caller')!.health, 'healthy') })
    for (const [caller, target] of [['owner', 'shared'], ['owner', 'same-owner'], ['version-caller', 'shared']]) {
      await observedCall(caller, target, 'ok', async (assert: Assertions) => { assert.equal((await call(caller, { target }) as { id: string }).id, target) })
    }
    if (side === 'client') {
      for (const action of ['work.bootstrap.create', 'work.bootstrap.abort']) {
        await observedCall('owner', 'shared', 'ok', async (assert: Assertions) => {
          const input = { action: 'dispatch', command: { action, text: 'private-content' } }
          const requestId = action === 'work.bootstrap.create' ? '05AE219F-26B4-4EDC-87ED-455A8808CABC' : 'private-content'
          assert.equal((await call('owner', { target: 'shared', input, requestId }) as { id: string }).id, 'shared')
        }, action)
      }
    }
    const before = await calls()
    for (const [caller, target, reason] of [
      ['owner', 'other-owner', /ownership boundary/], ['platform-caller', 'same-owner', /ownership boundary/],
      ['undeclared', 'shared', /did not declare/], ['owner', 'missing-scope', /declared ownership/], ['owner', 'absent', /requires absent@>=1.0.0/],
    ] as const) await observedCall(caller, target, 'error', async (assert: Assertions) => {
      await assert.rejects(call(caller, { target }), reason)
      assert.deepEqual(await calls(), before, 'rejected calls cannot execute the target provider')
      if (caller === 'undeclared') {
        const states = components()
        assert.equal(states.find(item => item.id === 'undeclared')!.health, 'critical')
        assert.match(states.find(item => item.id === 'undeclared')!.lastError!, /did not declare/)
      }
    })
    await install('shared', platform, [], '2.0.0')
    await observedCall('owner', 'shared', 'error', async (assert: Assertions) => {
      await assert.rejects(call('owner', { target: 'shared' }), /requires shared@>=1.0.0/)
      assert.deepEqual(await calls(), before, 'version changes are checked at each actual call')
      assert.equal(components().find(item => item.id === 'version-caller')!.health, 'critical')
      assert.match(components().find(item => item.id === 'version-caller')!.lastError!, /requires shared@>=1.0.0/)
    })
    await install('shared', platform, [], '1.0.0', (assert: Assertions) => { assert.equal(components().find(item => item.id === 'version-caller')!.health, 'healthy', 'dependency readiness recovers when the required target returns') })
    if (side === 'server') {
      const gate = join(root, 'authorization-gate')
      await observedCall('owner', 'same-owner', 'error', async (assert: Assertions) => {
        const waiting = call('owner', { target: 'same-owner', input: { blockFile: gate } })
        const rejected = assert.rejects(waiting, /requires same-owner@>=1.0.0/, 'authorization cannot license a replacement target version')
        try {
          const deadline = Date.now() + 5000
          for (;;) {
            try { await readFile(join(root, 'authorizing')); break } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
            assert.ok(Date.now() < deadline, 'delegated authorization did not start')
            await new Promise(resolve => setTimeout(resolve, 5))
          }
          await install('same-owner', business(), [], '2.0.0')
        } finally { await writeFile(gate, 'continue') }
        await rejected
        assert.deepEqual(await calls(), before)
      })
    }
    await observedOperation(flow, () => records, { name: side === 'client' ? 'plugins.close' : 'service.plugins.close', componentId: side === 'client' ? 'teams-core' : 'teams-business-host', terminal: 'ok' }, async (assert: Assertions) => {
      if (side === 'client') await client.close(); else await server.close()
      assert.deepEqual((await readFile(join(root, 'disposals'), 'utf8')).trim().split('\n').sort(), installed.sort(), 'all replaced and active Workers release their owned resources')
    })
  } finally {
    await client.close(); await server.close(); await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('auth-management reaches account-access through the real client host dependency contract', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-auth-dependency-'))
  const ctx = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'auth-dependency', emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  const sources = [{ key: 'fake-idp', kind: 'oauth2', name: 'Fake IdP', targetBaseUrl: 'http://127.0.0.1:1', oauth2: { clientId: 'client-1', authorizeUrl: 'http://127.0.0.1:1/authorize', exchangeUrl: 'http://127.0.0.1:1/token', userinfoUrl: 'http://127.0.0.1:1/userinfo', userinfoMethod: 'get', subjectClaims: ['userId'], displayNameClaims: [] } }]
  const service = createServer((request, response) => { request.resume(); response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(sources)) })
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve))
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30_000, undefined, () => readPlatformUiHostCapabilities(root))
  await installClientPlatformFixture(root, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored' }, async (assert: Assertions) => { await host.restore(); assert.equal(host.loaded.size, 0) })
  const applyPacked = async (pack: (version: string, file: string) => Promise<unknown>, version: string, componentId: string) => {
    const file = join(root, `${componentId}-${version}-artifact.json`)
    const artifact = await pack(version, file) as { manifest: FeatureBundleManifest; files: Record<string, string> }
    const manifest: FeatureBundleManifest = { ...artifact.manifest, sourceKind: artifact.manifest.sourceKind ?? 'teams' }
    const directory = join(root, 'sources', manifest.id, version)
    await mkdir(directory, { recursive: true })
    for (const [name, contents] of Object.entries(artifact.files)) await writeFile(join(directory, name), contents)
    await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
    await observedOperation(flow, () => records, { name: 'plugin.apply', componentId, terminal: 'ok', attributes: { version } }, async (assert: Assertions) => {
      assert.equal((await host.apply(manifest, directory)).version, version)
    })
  }
  try {
    const sessionDir = join(root, 'plugins/account-access/data')
    await mkdir(sessionDir, { recursive: true })
    await writeFile(join(sessionDir, 'session.json'), JSON.stringify({ businessUrl: `http://127.0.0.1:${(service.address() as { port: number }).port}`, username: 'owner', session: { userId: 'owner-user', accessToken: 'a'.repeat(43), refreshToken: 'b'.repeat(43) } }))
    await applyPacked(packAccountAccess, '1.0.0', 'account-access')
    await applyPacked((version, file) => packAuthManagement(version, file), '1.0.0', 'auth-management')
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'auth-management', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      const listed = await host.call('auth-management', { action: 'list' }) as { providers: Array<{ status: string }>; sourcesUnavailable?: string }
      assert.equal(listed.sourcesUnavailable, undefined, `the managed channel must reach account-access: ${listed.sourcesUnavailable}`)
      assert.equal(listed.providers.length, 1)
      assert.equal(listed.providers[0].status, 'anonymous')
      assert.equal(host.components().find(item => item.id === 'auth-management')!.health, 'healthy')
    })
    await applyPacked(packAccountAccess, '1.0.1', 'account-access')
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'auth-management', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      const compatible = await host.call('auth-management', { action: 'list' }) as { providers: Array<{ status: string }>; sourcesUnavailable?: string }
      assert.equal(compatible.sourcesUnavailable, undefined, 'a compatible provider update reuses the unchanged consumer artifact')
      assert.equal(compatible.providers[0].status, 'anonymous')
    })
    await applyPacked(packAccountAccess, '2.0.0', 'account-access')
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'auth-management', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      const mismatched = await host.call('auth-management', { action: 'list' }) as { providers: unknown[]; sourcesUnavailable?: string }
      assert.match(mismatched.sourcesUnavailable!, /requires account-access@>=1\.0\.0/)
      assert.deepEqual(mismatched.providers, [])
    })
    await applyPacked(packAccountAccess, '1.0.0', 'account-access')
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'auth-management', terminal: 'ok', attributes: { version: '1.0.0' } }, async (assert: Assertions) => {
      const restored = await host.call('auth-management', { action: 'list' }) as { providers: Array<{ status: string }>; sourcesUnavailable?: string }
      assert.equal(restored.sourcesUnavailable, undefined)
      assert.equal(restored.providers[0].status, 'anonymous')
    })
  } finally {
    await host.close()
    await telemetry.shutdown()
    await closeTestServer(service)
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('supported UI API inventory preserves immutable revisions and sessions across upgrade rollback and failed candidates', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-official-inventory-'))
  const ctx = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'official-inventory', emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  const hosts: BundleHost[] = []
  const start = async () => {
    const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000, undefined, undefined, 30_000, undefined, () => readPlatformUiHostCapabilities(root))
    hosts.push(host)
    await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored' }, async (assert: Assertions) => {
      await host.restore()
      assert.equal(host.loaded.size, host.installed().filter(entry => entry.enabled && entry.current.manifest.activation === 'eager').length)
    })
    return host
  }
  const service = createServer((request, response) => { request.resume(); response.setHeader('content-type', 'application/json'); response.end('[]') })
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve))
  try {
    await installClientPlatformFixture(root, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
    const sessionDir = join(root, 'plugins/account-access/data')
    await mkdir(sessionDir, { recursive: true })
    const sessionFile = join(sessionDir, 'session.json')
    const session = JSON.stringify({ businessUrl: `http://127.0.0.1:${(service.address() as { port: number }).port}`, username: 'owner', session: { userId: 'owner-user', accessToken: 'a'.repeat(43), refreshToken: 'b'.repeat(43) } })
    await writeFile(sessionFile, session)
    let host = await start()
    let attempt = 0
    const apply = async (bytes: Buffer, rejection?: RegExp) => {
      const terminal = rejection ? 'error' : 'ok'
      const parsed = JSON.parse(bytes.toString()) as { manifest: FeatureBundleManifest; files: Record<string, string> }
      const manifest: FeatureBundleManifest = { ...parsed.manifest, sourceKind: parsed.manifest.sourceKind ?? 'teams' }
      const stampedBytes = manifest.sourceKind === parsed.manifest.sourceKind ? bytes : Buffer.from(JSON.stringify({ ...parsed, manifest }))
      const hostContracts = derivePluginHostContracts(manifest)
      const transactionId = `inventory-upgrade-${++attempt}`
      await observedOperation(flow, () => records, { name: 'plugin.release', componentId: manifest.id, terminal, attributes: { version: manifest.version, 'update.transaction.id': transactionId } }, async (assert: Assertions) => {
        const applying = host.applyRelease({ componentId: manifest.id, version: manifest.version, artifact: 'http://127.0.0.1:1/unused', sha256: sha256(stampedBytes), hostApi: manifest.hostApi, uiApi: manifest.uiApi, sourceKind: manifest.sourceKind, ...(hostContracts === undefined ? {} : { hostContracts }), publisher: 'test', dependencies: manifest.dependencies, ...(manifest.startup === undefined ? {} : { startup: manifest.startup }) }, '', undefined, transactionId, stampedBytes)
        if (rejection) await assert.rejects(applying, rejection)
        else assert.equal((await applying).version, manifest.version)
      })
    }
    const close = () => observedOperation(flow, () => records, { name: 'plugins.close', componentId: 'teams-core', terminal: 'ok', event: 'plugins.shutdown.disposed', attributes: { remaining: 0 } }, async (assert: Assertions) => { await host.close(); assert.equal(host.loaded.size, 0) })
    for (const artifact of [oldAccount, oldGroups]) await apply(Buffer.from(JSON.stringify(artifact)), /current UI API/)
    const file = join(root, 'candidate.json')
    await packAccountAccess('1.3.5', file); await apply(await readFile(file))
    await packTeamGroups('2.0.0', file)
    const baselineGroups = await readFile(file)
    await apply(baselineGroups)
    const baseline = host.installed().map(({ current, previous, enabled }) => ({ current, previous, enabled }))
    await close(); host = await start()
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'team-groups', terminal: 'ok', attributes: { version: '2.0.0' } }, async (assert: Assertions) => {
      assert.deepEqual(await host.call('team-groups', { action: 'list' }), [])
      assert.deepEqual(host.installed().map(({ current, previous, enabled }) => ({ current, previous, enabled })), baseline, 'restart preserves complete supported inventory')
      assert.equal(await readFile(sessionFile, 'utf8'), session)
    })
    const altered = JSON.parse(baselineGroups.toString())
    altered.files[altered.manifest.business] += '\n// changed bytes at the same version\n'
    await apply(Buffer.from(JSON.stringify(altered)), /retained bundle version cannot change/)
    await packAccountAccess('1.4.0', file); await apply(await readFile(file))
    await packTeamGroups('2.1.0', file); await apply(await readFile(file))
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'team-groups', terminal: 'ok', attributes: { version: '2.1.0' } }, async (assert: Assertions) => {
      assert.deepEqual(await host.call('team-groups', { action: 'list' }), [])
      assert.deepEqual(host.components().map(item => [item.version, item.health]), [['1.4.0', 'healthy'], ['2.1.0', 'healthy']])
      assert.deepEqual(host.installed().map(item => item.previous), baseline.map(item => item.current), 'rollback revisions retain exact manifests, content digests and source digests')
      assert.equal(await readFile(sessionFile, 'utf8'), session, 'plugin updates and host restart preserve the existing session')
    })
    await close(); host = await start()
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'team-groups', terminal: 'ok', attributes: { version: '2.1.0' } }, async (assert: Assertions) => {
      assert.deepEqual(await host.call('team-groups', { action: 'list' }), [])
      assert.deepEqual(host.components().map(item => [item.version, item.health]), [['1.4.0', 'healthy'], ['2.1.0', 'healthy']])
      assert.deepEqual(host.installed().map(item => item.previous), baseline.map(item => item.current), 'rollback revisions retain exact manifests, content digests and source digests')
      assert.equal(await readFile(sessionFile, 'utf8'), session, 'plugin updates and host restart preserve the existing session')
    })
    const upgraded = host.installed()
    await apply(Buffer.from(JSON.stringify(altered)), /retained bundle version cannot change/)
    await packTeamGroups('2.2.0', file)
    const failing = JSON.parse(await readFile(file, 'utf8'))
    failing.files[failing.manifest.business] = `throw new Error('candidate startup failed');\n${failing.files[failing.manifest.business]}`
    await apply(Buffer.from(JSON.stringify(failing)), /candidate startup failed/)
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'team-groups', terminal: 'ok', attributes: { version: '2.1.0' } }, async (assert: Assertions) => {
      assert.deepEqual(await host.call('team-groups', { action: 'list' }), [])
      assert.deepEqual(host.installed(), upgraded, 'failed initialization cannot replace current or previous inventory')
      assert.equal(await readFile(sessionFile, 'utf8'), session)
    })
    for (const id of ['team-groups', 'account-access']) await observedOperation(flow, () => records, { name: 'plugin.rollback', componentId: id, terminal: 'ok' }, async (assert: Assertions) => {
      assert.equal((await host.rollback(id)).version, id === 'team-groups' ? '2.0.0' : '1.3.5')
    })
    await close(); host = await start()
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'team-groups', terminal: 'ok', attributes: { version: '2.0.0' } }, async (assert: Assertions) => {
      assert.deepEqual(await host.call('team-groups', { action: 'list' }), [])
      assert.deepEqual(host.installed().map(item => item.current), baseline.map(item => item.current))
      assert.deepEqual(host.installed().map(item => item.previous), upgraded.map(item => item.current))
      assert.equal(await readFile(sessionFile, 'utf8'), session, 'supported rollback and restart preserve the session')
    })
    await close()
    const inventoryFile = join(root, 'inventory.json')
    const supportedInventory = await readFile(inventoryFile, 'utf8')
    for (const revision of ['current', 'previous']) {
      const rows = JSON.parse(supportedInventory)
      rows.find((row: { current?: { manifest: { id: string } } }) => row.current?.manifest.id === 'team-groups')[revision].manifest.uiApi = '1'
      const unsupported = JSON.stringify(rows)
      await writeFile(inventoryFile, unsupported)
      const rejectedHost = new BundleHost(ctx, createClientInstallationServices(join(root, 'artifacts'), inventoryFile), createPluginIsolationObservation, 5000, undefined, undefined, 30_000, undefined, () => readPlatformUiHostCapabilities(root))
      hosts.push(rejectedHost)
      await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'error' }, async (assert: Assertions) => {
        await assert.rejects(rejectedHost.restore(), /current UI API/)
        assert.equal(rejectedHost.loaded.size, 0)
        assert.equal(await readFile(inventoryFile, 'utf8'), unsupported, 'unsupported inventory is rejected without rewriting or clearing it')
        assert.equal(await readFile(sessionFile, 'utf8'), session)
      })
    }
    await writeFile(inventoryFile, supportedInventory)
    host = await start()
  } finally {
    await Promise.all(hosts.map(host => host.close()))
    await telemetry.shutdown()
    await closeTestServer(service)
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('official role-aware baseline inventory carries myRole through the client chain and stays immutable', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-official-roles-'))
  const ctx = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'official-roles', emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  const listed = [{ id: 'g-1', name: '工具管理灰度组', description: '阶段一', ownerUserId: 'u-owner', createdAt: '2026-09-17T00:00:00.000Z', memberCount: 2, myRole: 'admin' }]
  const roster = [
    { groupId: 'g-1', userId: 'u-admin', role: 'admin', createdAt: '2026-09-17T00:00:00.000Z', id: 'u-admin', username: 'admin-user' },
    { groupId: 'g-1', userId: 'u-plain', role: 'member', createdAt: '2026-09-17T00:00:00.000Z', id: 'u-plain', username: 'plain-user' },
  ]
  const service = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk })
    request.on('end', () => {
      const input = body ? (JSON.parse(body) as { input?: { action?: string } }).input : undefined
      response.setHeader('content-type', 'application/json')
      if (request.url === '/business/team-groups-server/call' && input?.action === 'list') response.end(JSON.stringify(listed))
      else if (request.url === '/business/team-groups-server/call' && input?.action === 'members') response.end(JSON.stringify(roster))
      else response.end('{}')
    })
  })
  await new Promise<void>(resolve => service.listen(0, '127.0.0.1', resolve))
  const hosts: BundleHost[] = []
  const start = async () => {
    const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'artifacts'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
    hosts.push(host)
    await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored' }, async (assert: Assertions) => {
      await host.restore()
      assert.equal(host.loaded.size, host.installed().filter(entry => entry.enabled && entry.current.manifest.activation === 'eager').length)
    })
    return host
  }
  try {
    const sessionDir = join(root, 'plugins/account-access/data')
    await mkdir(sessionDir, { recursive: true })
    const sessionFile = join(sessionDir, 'session.json')
    const session = JSON.stringify({ businessUrl: `http://127.0.0.1:${(service.address() as { port: number }).port}`, username: 'owner', session: { userId: 'owner-user', accessToken: 'a'.repeat(43), refreshToken: 'b'.repeat(43) } })
    await writeFile(sessionFile, session)
    let host = await start()
    let attempt = 0
    const apply = async (bytes: Buffer, terminal: 'ok' | 'error' = 'ok') => {
      const { manifest } = JSON.parse(bytes.toString())
      const transactionId = `roles-baseline-${++attempt}`
      await observedOperation(flow, () => records, { name: 'plugin.release', componentId: manifest.id, terminal, attributes: { version: manifest.version, 'update.transaction.id': transactionId } }, async (assert: Assertions) => {
        const applying = host.applyRelease({ componentId: manifest.id, version: manifest.version, artifact: 'http://127.0.0.1:1/unused', sha256: sha256(bytes), hostApi: manifest.hostApi, publisher: 'test', dependencies: manifest.dependencies }, '', undefined, transactionId, bytes)
        if (terminal === 'error') await assert.rejects(applying, /retained bundle version cannot change/)
        else assert.equal((await applying).version, manifest.version)
      })
    }
    for (const artifact of [baselineAccount, baselineGroups]) await apply(Buffer.from(JSON.stringify(artifact)))
    await observedOperation(flow, () => records, { name: 'plugins.close', componentId: 'teams-core', terminal: 'ok', event: 'plugins.shutdown.disposed', attributes: { remaining: 0 } }, async (assert: Assertions) => { await host.close(); assert.equal(host.loaded.size, 0) })
    host = await start()
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'team-groups', terminal: 'ok', attributes: { version: '1.3.0' } }, async (assert: Assertions) => {
      assert.deepEqual(await host.call('team-groups', { action: 'list' }), listed, 'myRole survives the real client bundle, dependency and session chain')
      assert.equal(await readFile(sessionFile, 'utf8'), session, 'the baseline install preserves the existing session')
      const module = await importFixtureModule(`data:text/javascript;base64,${Buffer.from(baselineGroups.files['ui.js']!).toString('base64')}`)
      assert.equal(typeof module.mount, 'function')
      assert.deepEqual(module.groupAbilities('owner'), { canEditGroup: true, canManageMembers: true, canDeleteGroup: true })
      assert.deepEqual(module.groupAbilities('member'), { canEditGroup: false, canManageMembers: false, canDeleteGroup: false })
      assert.deepEqual(module.groupAbilities('auditor'), { canEditGroup: false, canManageMembers: false, canDeleteGroup: false })
    })
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'team-groups', terminal: 'ok', attributes: { version: '1.3.0' } }, async (assert: Assertions) => {
      assert.deepEqual(await host.call('team-groups', { action: 'members', groupId: listed[0].id }), roster, 'member roles survive the same chain')
    })
    const mutated = { ...baselineGroups, manifest: { ...baselineGroups.manifest, dependencies: baselineGroups.manifest.dependencies!.map(dependency => dependency.componentId === 'account-access' ? { ...dependency, range: '>=1.0.0-0 <3.0.0-0' } : dependency) } }
    await apply(Buffer.from(JSON.stringify(mutated)), 'error')
    await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'team-groups', terminal: 'ok', attributes: { version: '1.3.0' } }, async (assert: Assertions) => {
      assert.deepEqual(await host.call('team-groups', { action: 'list' }), listed, 'a rejected re-apply leaves the retained baseline serving')
    })
  } finally {
    await Promise.all(hosts.map(host => host.close()))
    await telemetry.shutdown()
    await closeTestServer(service)
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('client hosts reject releases declaring tools instead of installing them silently', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-client-tools-boundary-'))
  const ctx = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'client-tools-boundary', emit: record => { records.push(record) } })
  telemetry.provide(ctx)
  const client = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
  await client.restore()
  const bytes = Buffer.from('client-bundle-bytes')
  const declaredTool = { name: '@fixture/cli', version: '1.0.0', entry: 'scripts/run.js',
    platforms: { 'win32-x64': { tarball: 'fixture-cli.tgz', sha256: 'a'.repeat(64) } } }
  const release = { componentId: 'toolful-feature', version: '1.0.0', hostApi: '4', artifact: 'http://127.0.0.1:9/artifact.json',
    sha256: sha256(bytes), publisher: 'fixture', dependencies: [], tools: [declaredTool] }
  try {
    await observedOperation(flow, () => records, { name: 'plugin.release', componentId: 'toolful-feature', terminal: 'error' }, async (assert: Assertions) => {
      await assert.rejects(client.prepareRelease(release, undefined, undefined, bytes),
        /declared tools are not supported by the client host/,
        'the rejection must fire on the host capability boundary before any artifact parsing or installation')
    })
  } finally {
    await client.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('on-demand BundleHost activation boots independent sibling dependencies concurrently while preserving diamond deduplication and topological order', {
  category: 'unit',
  reason: 'Deterministic file-barrier guard proving sibling dependencies activate concurrently, diamond dependencies activate once, and topological order holds without timing thresholds.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-parallel-dag-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'parallel-dag', emit: () => {} })
  telemetry.provide(ctx)
  const client = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
  await client.restore()
  const orderFile = join(root, 'order.log')
  const writeBundle = async (id: string, deps: string[], code: string) => {
    const manifest: FeatureBundleManifest = {
      id,
      version: '1.0.0',
      hostApi: '4',
      startup: 'optional',
      business: 'business.mjs',
      contract: 'contract.mjs',
      dependencies: deps.map(componentId => ({ componentId, range: '>=1.0.0 <2.0.0-0' })),
      pluginScope: platform,
    }
    const dir = join(root, 'src', id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'business.mjs'), code)
    await writeFile(join(dir, 'contract.mjs'), 'export {}')
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    await client.apply(manifest, dir)
  }
  const armedFile = join(root, 'barrier.armed')
  const barrierCode = (selfName: string, peerName: string) => `
    import { appendFile, writeFile, access } from 'node:fs/promises';
    export const version = '1.0.0';
    export default async ctx => {
      let armed = false;
      try { await access(${JSON.stringify(armedFile)}); armed = true } catch (err) { if (err.code !== 'ENOENT') throw err }
      if (armed) {
        await writeFile(${JSON.stringify(join(root, `${selfName}.started`))}, '1');
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          try { await access(${JSON.stringify(join(root, `${peerName}.started`))}); break }
          catch (err) { if (err.code !== 'ENOENT') throw err; await new Promise(r => setTimeout(r, 15)) }
        }
        await access(${JSON.stringify(join(root, `${peerName}.started`))});
      }
      await appendFile(${JSON.stringify(orderFile)}, ${JSON.stringify(selfName + '\n')});
      ctx.provide(${JSON.stringify(selfName)}, { version, health: () => true, call: async () => ({ id: ${JSON.stringify(selfName)} }) });
    };
  `
  try {
    await writeBundle('dag-leaf', [], `
      import { appendFile } from 'node:fs/promises';
      export const version = '1.0.0';
      export default async ctx => {
        await appendFile(${JSON.stringify(orderFile)}, 'dag-leaf\\n');
        ctx.provide('dag-leaf', { version, health: () => true, call: async () => ({ id: 'dag-leaf' }) });
      };
    `)
    await writeBundle('dag-branch-a', ['dag-leaf'], barrierCode('dag-branch-a', 'dag-branch-b'))
    await writeBundle('dag-branch-b', ['dag-leaf'], barrierCode('dag-branch-b', 'dag-branch-a'))
    await writeBundle('dag-root', ['dag-branch-a', 'dag-branch-b'], `
      import { appendFile } from 'node:fs/promises';
      export const version = '1.0.0';
      export default async ctx => {
        await appendFile(${JSON.stringify(orderFile)}, 'dag-root\\n');
        ctx.provide('dag-root', { version, health: () => true, call: async () => ({ ok: true }) });
      };
    `)
    await client.close()

    const ctx2 = new Context()
    const telemetry2 = setupTelemetry({ serviceName: 'parallel-dag-2', emit: () => {} })
    telemetry2.provide(ctx2)
    const client2 = new BundleHost(ctx2, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 5000)
    try {
      await rm(orderFile, { force: true })
      await rm(join(root, 'dag-branch-a.started'), { force: true })
      await rm(join(root, 'dag-branch-b.started'), { force: true })
      await writeFile(armedFile, '1')
      await client2.restore()
      checkpoint.equal(client2.loaded.size, 0, 'all optional bundles start dormant')
      const result = await client2.call('dag-root', {})
      checkpoint.deepEqual(result, { ok: true })
      const lines = (await readFile(orderFile, 'utf8')).trim().split('\n')
      checkpoint.equal(lines.filter(item => item === 'dag-leaf').length, 1, 'diamond dependency activates exactly once')
      checkpoint.equal(lines[0], 'dag-leaf', 'leaf activates before both sibling branches')
      checkpoint.equal(lines[lines.length - 1], 'dag-root', 'root consumer activates after both sibling branches')
      checkpoint.deepEqual(lines.slice(1, 3).sort(), ['dag-branch-a', 'dag-branch-b'], 'both sibling branches crossed the concurrency barrier')
    } finally {
      await client2.close()
      await telemetry2.shutdown()
    }
  } finally {
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})
