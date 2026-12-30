// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { SUPPORTED_UI_API_VERSIONS } from '../../../../client/ui/src/contracts/ui.js'
import { prepareClientReinstallCopy } from '../../../../client/application/src/reinstall-state.js'
import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { context, propagation } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'

import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyInstallState } from '../../../../client/installation/src/client-install.js'
import { packAccountAccess } from '../../../../../business/foundation/account-access/src/client/pack.js'
import { packAgentAdapterIcode } from '../../../../../business/domain/agent-adapter-icode/pack.js'
import { packTeamGroups } from '../../../../../business/foundation/team-groups/src/client/pack.js'
import { BundleHost } from '../../../../client/plugins/src/bundle-host.js'
import { observedTestContext } from '../../../../../engineering/testing/observed-operation-flow.js'
import { tmpdir } from 'node:os'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { CLIENT_HOST_CONTRACT_VERSION, derivePluginHostContracts } from '../../../../../engineering/release/contracts/client-host-contracts.js'
import type { ClientInstallPolicy } from '../../../../../engineering/release/contracts/client-install.js'
import type { ClientInstallPlan } from '../../../../client/installation/src/install-plan.js'
import { installPlanPlugins } from '../../../../client/installation/src/install-plan-plugins.js'

async function bundle(root: string, id: string, version: string, healthy = true, uiApi = '2', clientInstall?: ClientInstallPolicy) {
  const metadata = { sourceKind: 'teams' as const, runtimePlatform: `${process.platform}-${process.arch}` }
  const body = JSON.stringify({ manifest: { id, version, ...metadata, clientInstall, hostApi: '4', uiApi, business: 'business.js', ui: 'ui.js', contract: 'contract.js', contributions: ['page', 'settings'].map(slot => ({ id: `${id}-${slot}`, slot, title: id })) }, files: {
    'business.js': `export const version=${JSON.stringify(version)};export default function(ctx){ctx.provide(${JSON.stringify(id)},{version,health:()=>${healthy},call:()=>({version})})}`,
    'ui.js': `export const uiApi=${JSON.stringify(uiApi)};export const version=${JSON.stringify(version)};export default function(){}`,
    'contract.js': 'export const contract={}',
  } })
  const bytes = Buffer.from(body), digest = sha256(bytes)
  await mkdir(root, { recursive: true })
  await writeFile(join(root, digest), bytes)
  return { componentId: id, version, ...metadata, publisher: 'icode-teams-official', type: 'feature' as const, hostApi: '4', uiApi, dependencies: [], url: 'http://127.0.0.1:1/unreachable', size: bytes.length, sha256: digest }
}
const plan = (artifacts: ClientInstallPlan['artifacts']): ClientInstallPlan => ({ schemaVersion: 2, planId: 'b'.repeat(64), environment: 'test', platform: 'linux-x64', version: '1.0.0', artifacts })
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
propagation.setGlobalPropagator(new W3CTraceContextPropagator())

caseTest('plugin preparation enforces both the plan and the packaged policy against the actual client architecture', {
  category: 'unit', reason: 'Exercises downloaded artifact admission before the plugin is added to the local inventory.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-plugin-architecture-'))
  const downloads = join(root, 'downloads')
  const target = `${process.platform}-${process.arch}`
  const restricted: ClientInstallPolicy = {
    default: true, platforms: [target === 'linux-x64' ? 'linux-arm64' : 'linux-x64'], capabilities: [],
  }
  const portable = { default: true, capabilities: [] }
  try {
    for (const source of ['plan', 'artifact'] as const) {
      const artifact = await bundle(downloads, 'restricted-plugin', '1.0.0', true, '2', source === 'artifact' ? restricted : portable)
      const request = plan([{ ...artifact, clientInstall: source === 'plan' ? restricted : portable }])
      await checkpoint.rejects(installPlanPlugins({ plan: request, dataDir: join(root, source), downloads, businessUrl: 'http://127.0.0.1:1', nodeId: 'fixture', pending: true }),
        new RegExp(`plugin restricted-plugin does not support ${target}`))
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('first installation expands a frozen Skill data component and the actual consumer Worker reads only its committed dependency', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-install-builtin-skill-')), dataDir = join(root, 'candidate'), downloads = join(root, 'downloads')
  const { packBuiltinSkill } = await import('../../../../../engineering/release/build/builtin-skills.js')
  const { BuiltinSkillStore } = await import('../../../../client/installation/src/builtin-skill-store.js')
  let records: TelemetryRecord[] = []
  const operation = bindObservedOperation(flow, () => records, { name: 'client.install.plugins', componentId: 'client-install', terminal: 'ok', checkpoints: {
    installed: { event: 'client.install.plugins.inventory_verified', attributes: { components: 2 } },
  } })
  try {
    await mkdir(downloads)
    const skill = await packBuiltinSkill(process.cwd(), 'teams-collaboration', '1.0.0'), skillBytes = Buffer.from(JSON.stringify(skill)), digest = sha256(skillBytes)
    await writeFile(join(downloads, digest), skillBytes)
    const manifest = { id: 'skill-consumer', version: '9.0.0', hostApi: '4', sourceKind: 'teams' as const, business: 'business.js', contract: 'contract.js', contributions: [],
      dependencies: [{ componentId: skill.componentId, range: '>=1.0.0-0 <2.0.0-0', host: 'resource' as const }] }
    const consumer = Buffer.from(JSON.stringify({ manifest, files: { 'business.js': `export const version='9.0.0';export default (ctx,config)=>ctx.provide('skill-consumer',{version,health:()=>true,call:()=>config.resources.skills('skill-consumer')})`, 'contract.js': 'export const contract={}' } }))
    const consumerDigest = sha256(consumer)
    await writeFile(join(downloads, consumerDigest), consumer)
    const artifacts: ClientInstallPlan['artifacts'] = [
      { componentId: skill.componentId, version: skill.version, type: 'skill', hostApi: 'skill-v1', publisher: 'icode-teams-official', dependencies: skill.dependencies, url: 'http://127.0.0.1:1/skill', sha256: digest, size: skillBytes.length },
      { componentId: manifest.id, version: manifest.version, type: 'feature', hostApi: manifest.hostApi, sourceKind: manifest.sourceKind, publisher: 'icode-teams-official', dependencies: manifest.dependencies, url: 'http://127.0.0.1:1/consumer', sha256: consumerDigest, size: consumer.length },
    ]
    await operation.checkpoint('installed', (assert: Assertions) => operation.run(async () => {
      try {
        const installed = await installPlanPlugins({ plan: plan(artifacts), dataDir, downloads, businessUrl: 'http://127.0.0.1:1', nodeId: 'fixture', pending: true })
        assert.equal(installed.find(item => item.id === skill.componentId)?.type, 'skill')
        assert.equal(installed.find(item => item.id === skill.componentId)?.installation?.artifactSha256, digest)
        const carrier = observedTestContext('installed-skill-reader')
        const host = new BundleHost(carrier.context, createClientInstallationServices(join(dataDir, 'native-artifacts'), join(dataDir, 'native-inventory.json')), createPluginIsolationObservation)
        host.setBuiltinResources(new BuiltinSkillStore(dataDir))
        try {
          await host.restore(undefined, true)
          const selected = await host.call('skill-consumer', {}) as Array<{ artifact: { componentId: string; version: string }; sha256: string }>
          assert.equal(selected.length, 1); assert.equal(selected[0]!.sha256, digest); assert.equal(selected[0]!.artifact.version, skill.version)
        } finally { await host.close(); await carrier.context.fiber.dispose() }
      } finally { records = (await readFile(join(dataDir, 'install-telemetry.ndjson'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    }))
  } finally { await rm(root, { recursive: true, force: true }) }
})
const platforms = (supportedUiApis: string[]) => ['client-core', 'client-web-gateway', 'client-ui', 'client-installer'].map(componentId => ({ componentId, version: '1.0.0',
    type: 'platform' as const, hostApi: 'component-v1', publisher: 'icode-teams-official', supportedUiApis,
    ...(componentId === 'client-core' || componentId === 'client-web-gateway' ? { clientHostContractVersion: CLIENT_HOST_CONTRACT_VERSION } : {}),
    dependencies: [], size: 1, sha256: 'a'.repeat(64), url: 'http://127.0.0.1:1/platform' }))

flowTest('reinstall refuses retained UI API 5 activation on unsupported platforms while preserving copied inventory', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-retained-ui-install-'))
  const downloads = join(root, 'downloads'), live = join(root, 'live'), candidate = join(root, 'candidate')
  const shared = { downloads, businessUrl: 'http://127.0.0.1:1', nodeId: 'pending-device', pending: true }
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const check = async (dataDir: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) => {
    let records: TelemetryRecord[] = []
    const operation = bindObservedOperation(flow, () => records, { name: 'client.install.plugins', componentId: 'client-install', terminal, checkpoints: {
      result: terminal === 'ok' ? { event: 'client.install.plugins.inventory_verified', attributes: { components: 1 } }
        : { event: 'operation.failed', attributes: { name: 'client.install.plugins' } },
    } })
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      try { await body(assert) }
      finally { records = (await readFile(join(dataDir, 'install-telemetry.ndjson'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    }))
  }
  try {
    const optional = await bundle(downloads, 'unpublished-ui', '9.0.0', true, '5')
    await check(live, 'ok', async (assert: Assertions) => {
      assert.equal((await installPlanPlugins({ ...shared, dataDir: live, plan: plan([...platforms(['4', '5']), optional]) }))[0]!.health, 'pending')
    })
    const before = await readFile(join(live, 'native-inventory.json'), 'utf8')
    await cp(live, candidate, { recursive: true })
    await check(candidate, 'error', async (assert: Assertions) => {
      await assert.rejects(installPlanPlugins({ ...shared, dataDir: candidate, plan: plan(platforms(['4'])) }), /unpublished-ui@9.0.0 requires UI API 5/)
      assert.equal(await readFile(join(live, 'native-inventory.json'), 'utf8'), before)
      assert.equal(await readFile(join(candidate, 'native-inventory.json'), 'utf8'), before)
    })
    await check(candidate, 'ok', async (assert: Assertions) => {
      const installed = await installPlanPlugins({ ...shared, dataDir: candidate, plan: plan(platforms(['4', '5'])) })
      assert.equal(installed[0]!.id, 'unpublished-ui')
      assert.equal(installed[0]!.health, 'pending')
    })
    const rows = JSON.parse(await readFile(join(candidate, 'native-inventory.json'), 'utf8'))
    rows.find((row: { current?: { manifest: { id: string } } }) => row.current?.manifest.id === 'unpublished-ui').enabled = false
    await writeFile(join(candidate, 'native-inventory.json'), JSON.stringify(rows))
    await check(candidate, 'ok', async (assert: Assertions) => {
      const installed = await installPlanPlugins({ ...shared, dataDir: candidate, plan: plan(platforms(['4'])) })
      assert.equal(installed[0]!.health, 'offline')
      assert.equal(installed[0]!.installation!.enabled, false)
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('reinstall rejects activation of a disabled plugin before changing copied inventory', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-disabled-plugin-install-'))
  const dataDir = join(root, 'state'), downloads = join(root, 'downloads')
  const shared = { dataDir, downloads, businessUrl: 'http://127.0.0.1:1', nodeId: 'pending-device', pending: true }
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const check = async (terminal: 'ok' | 'error', components: number, body: (assert: Assertions) => Promise<void>) => {
    let records: TelemetryRecord[] = []
    const operation = bindObservedOperation(flow, () => records, { name: 'client.install.plugins', componentId: 'client-install', terminal, checkpoints: {
      result: terminal === 'ok' ? { event: 'client.install.plugins.inventory_verified', attributes: { components } }
        : { event: 'operation.failed', attributes: { name: 'client.install.plugins' } },
    } })
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      try { await body(assert) }
      finally { records = (await readFile(join(dataDir, 'install-telemetry.ndjson'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    }))
  }
  try {
    const optional = await bundle(downloads, 'optional-plugin', '1.0.0')
    await check('ok', 1, async (assert: Assertions) => {
      assert.equal((await installPlanPlugins({ ...shared, plan: plan([optional]) })).length, 1)
    })
    const file = join(dataDir, 'native-inventory.json')
    const rows = JSON.parse(await readFile(file, 'utf8'))
    rows[0].enabled = false
    const disabled = JSON.stringify(rows)
    await writeFile(file, disabled)
    await check('error', 0, async (assert: Assertions) => {
      await assert.rejects(installPlanPlugins({ ...shared, plan: plan([optional]) }), /would enable disabled plugin: optional-plugin/)
      assert.equal(await readFile(file, 'utf8'), disabled)
    })
    await check('ok', 1, async (assert: Assertions) => {
      const components = await installPlanPlugins({ ...shared, plan: plan([]) })
      assert.equal(components.length, 1)
      assert.equal(components[0].installation!.enabled, false)
      assert.equal(components[0].health, 'offline')
      assert.equal(await readFile(file, 'utf8'), disabled)
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

flowTest('installation uses already downloaded plugins, upgrades defaults and retains nondefault plugins in copied state', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-plugin-install-'))
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const check = async (dataDir: string, terminal: 'ok' | 'error', planned: number, body: (assert: Assertions) => Promise<void>) => {
    let records: TelemetryRecord[] = []
    const operation = bindObservedOperation(flow, () => records, { name: 'client.install.plugins', componentId: 'client-install', terminal, checkpoints: {
      result: terminal === 'ok' ? { event: 'client.install.plugins.inventory_verified', attributes: { planned, components: 2 } } : { event: 'operation.failed', attributes: { name: 'client.install.plugins', planId: 'b'.repeat(64) } },
    } })
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      try { await body(assert) }
      finally { records = (await readFile(join(dataDir, 'install-telemetry.ndjson'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    }))
  }
  try {
    const downloads = join(root, 'downloads'), live = join(root, 'live'), candidate = join(root, 'candidate')
    const defaults = await bundle(downloads, 'default-plugin', '1.0.0')
    const custom = await bundle(downloads, 'custom-plugin', '1.0.0')
    const shared = { downloads, businessUrl: 'http://127.0.0.1:1', nodeId: 'pending-device', pending: true }
    await check(live, 'ok', 2, async (assert: Assertions) => {
      const installed = await installPlanPlugins({ ...shared, dataDir: live, plan: plan([defaults, custom]) }); assert.equal(installed.length, 2)
    })
    for (const patch of [{ sourceKind: 'third-party' as const }, { runtimePlatform: process.platform === 'linux' ? 'darwin-arm64' : 'linux-x64' }, { sourceKind: undefined }]) {
      const rejected = join(root, 'rejected-' + Object.keys(patch)[0] + '-' + String(Object.values(patch)[0]))
      await check(rejected, 'error', 1, async (assert: Assertions) => {
        await assert.rejects(installPlanPlugins({ ...shared, dataDir: rejected, plan: plan([{ ...defaults, ...patch }]) }), /release (source kind|runtime platform) differs/)
      })
    }
    await writeFile(join(live, 'user-data'), 'keep user data')
    const before = await readFile(join(live, 'native-inventory.json'), 'utf8')
    const retainedBefore = JSON.parse(before).find((item: { current?: { manifest: { id: string } } }) => item.current?.manifest.id === 'custom-plugin')
    await cp(live, candidate, { recursive: true })
    const next = await bundle(downloads, 'default-plugin', '2.0.0')
    await check(candidate, 'ok', 1, async (assert: Assertions) => {
    const installed = await installPlanPlugins({ ...shared, dataDir: candidate, plan: plan([next]) })
    assert.ok(installed.some(item => item.id === 'default-plugin' && item.version === '2.0.0'))
    assert.ok(installed.some(item => item.id === 'custom-plugin' && item.version === '1.0.0'))
    const retainedAfter = JSON.parse(await readFile(join(candidate, 'native-inventory.json'), 'utf8')).find((item: { current?: { manifest: { id: string } } }) => item.current?.manifest.id === 'custom-plugin')
    assert.equal(retainedBefore.current.sourceSha256, custom.sha256)
    assert.deepEqual(retainedAfter, retainedBefore, 'retained plugin activation preserves source proof and the complete inventory entry')
    assert.equal(await readFile(join(candidate, 'user-data'), 'utf8'), 'keep user data')
    assert.equal(await readFile(join(live, 'native-inventory.json'), 'utf8'), before)
    })
    await check(candidate, 'ok', 1, async (assert: Assertions) => {
    const restarted = await installPlanPlugins({ ...shared, dataDir: candidate, plan: plan([next]) })
    assert.equal(restarted.length, 2)
    })
    const bad = await bundle(downloads, 'default-plugin', '3.0.0', false)
    await check(candidate, 'ok', 1, async (assert: Assertions) => {
    const installed = await installPlanPlugins({ ...shared, dataDir: candidate, plan: plan([bad]) })
    assert.equal(installed.find(item => item.id === 'default-plugin')?.health, 'pending')
    assert.equal(installed.find(item => item.id === 'default-plugin')?.version, '3.0.0')
    assert.equal(await readFile(join(live, 'native-inventory.json'), 'utf8'), before)
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})


flowTest('explicit reinstall replaces obsolete default code while preserving device identity, Chrys data and strict nondefault admission', { category: 'business' }, async flow => {
  const workspace = await mkdtemp(join(tmpdir(), 'icode-reinstall-old-defaults-'))
  const root = join(workspace, 'installed'), live = join(root, 'state'), candidate = join(workspace, 'candidate'), downloads = join(workspace, 'downloads')
  const execute = promisify(execFile)
  const shared = { downloads, businessUrl: 'http://127.0.0.1:1', nodeId: 'existing-device', pending: true }
  const check = async (dataDir: string, terminal: 'ok' | 'error', body: (assert: Assertions) => Promise<void>) => {
    let records: TelemetryRecord[] = []
    const operation = bindObservedOperation(flow, () => records, { name: 'client.install.plugins', componentId: 'client-install', terminal, checkpoints: {
      result: terminal === 'ok' ? { event: 'client.install.plugins.inventory_verified', attributes: { planned: 2, components: 2 } }
        : { event: 'operation.failed', attributes: { name: 'client.install.plugins' } },
    } })
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      try { await body(assert) }
      finally { records = (await readFile(join(dataDir, 'install-telemetry.ndjson'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    }))
  }
  try {
    await mkdir(live, { recursive: true }); await mkdir(downloads)
    const credentials = 'ICODE_PROFILE=test\nICODE_SERVER_URL=http://127.0.0.1:1\nICODE_NODE_ID=existing-device\nICODE_NODE_CREDENTIAL=existing-node-secret\nICODE_LOCAL_CREDENTIAL=existing-local-secret\n'
    await writeFile(join(live, 'client.env'), credentials)
    await mkdir(join(live, 'plugins/agent-adapter-icode/data'), { recursive: true })
    await writeFile(join(live, 'plugins/agent-adapter-icode/data/user-settings.json'), '{"keep":"Chrys settings"}')
    await mkdir(join(root, 'chrys/sessions'), { recursive: true })
    await writeFile(join(root, 'chrys/sessions/session.json'), '{"keep":"conversation"}')
    type OldRevision = { digest: string; manifest: { id: string; version: string; hostApi: string; business: string; contract: string; dependencies: Array<{ componentId: string; version: string }> } }
    const originals: Array<{ current: OldRevision; previous: OldRevision; enabled: boolean }> = []
    for (const id of ['account-access', 'team-groups']) {
      const manifest = { id, version: '0.0.3-test.2', hostApi: '4', business: 'business.js', contract: 'contract.js',
        dependencies: id === 'team-groups' ? [{ componentId: 'account-access', version: '0.0.3-test.2' }] : [] }
      const files = { 'business.js': 'throw new Error("obsolete plugin must never execute during reinstall")', 'contract.js': 'export const contract={}' }
      const digest = sha256(Buffer.from(JSON.stringify({ manifest, files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)).map(([name, source]) => [name, Buffer.from(source).toString('base64')])) })))
      const directory = join(live, 'native-artifacts', digest)
      await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
      for (const [name, source] of Object.entries(files)) await writeFile(join(directory, name), source)
      originals.push({ current: { manifest, digest }, previous: { manifest, digest }, enabled: true })
    }
    const inventory = JSON.stringify(originals)
    await writeFile(join(live, 'native-inventory.json'), inventory)
    const artifacts: ClientInstallPlan['artifacts'] = []
    for (const [id, pack] of [['account-access', packAccountAccess], ['team-groups', packTeamGroups]] as const) {
      const file = join(downloads, `${id}.json`), packed = await pack('1.1.0', file)
      packed.manifest.sourceKind = 'teams'
      const bytes = Buffer.from(JSON.stringify(packed))
      const digest = sha256(bytes); await writeFile(join(downloads, digest), bytes)
      const hostContracts = derivePluginHostContracts(packed.manifest)
      artifacts.push({ componentId: id, version: '1.1.0', publisher: 'icode-teams-official', type: 'feature' as const, sourceKind: 'teams', hostApi: packed.manifest.hostApi,
        ...(packed.manifest.uiApi === undefined ? {} : { uiApi: packed.manifest.uiApi }), ...(hostContracts === undefined ? {} : { hostContracts }), dependencies: packed.manifest.dependencies ?? [], ...(packed.manifest.startup === undefined ? {} : { startup: packed.manifest.startup }),
        url: 'http://127.0.0.1:1/unreachable', size: bytes.length, sha256: digest })
    }
    const currentPlatforms = platforms([...SUPPORTED_UI_API_VERSIONS])
    artifacts.push(...currentPlatforms)
    await mkdir(candidate)
    await copyInstallState(root, candidate, prepareClientReinstallCopy)
    const dataDir = join(candidate, 'state')
    await check(dataDir, 'ok', async (assert: Assertions) => {
      await execute(process.execPath, ['--import', 'tsx', resolve('framework/client/installation/src/bootstrap-client.ts'), '--output', join(dataDir, 'client.env')], {
        env: { ...process.env, ICODE_INSTALL_ROOT: candidate, ICODE_DATA_DIR: dataDir, ICODE_PROFILE: 'test', ICODE_SERVER_URL: shared.businessUrl },
      })
      await installPlanPlugins({ ...shared, dataDir, plan: plan(artifacts) })
      const environment = await readFile(join(dataDir, 'client.env'), 'utf8')
      for (const line of credentials.trim().split('\n')) assert.ok(environment.split('\n').includes(line))
      assert.equal(await readFile(join(live, 'client.env'), 'utf8'), credentials)
      assert.equal(await readFile(join(live, 'native-inventory.json'), 'utf8'), inventory)
      assert.equal(await readFile(join(dataDir, 'plugins/agent-adapter-icode/data/user-settings.json'), 'utf8'), '{"keep":"Chrys settings"}')
      assert.equal(await readFile(join(root, 'chrys/sessions/session.json'), 'utf8'), '{"keep":"conversation"}')
      const replaced = JSON.parse(await readFile(join(dataDir, 'native-inventory.json'), 'utf8'))
      assert.ok(replaced.every((row: any) => row.current.manifest.version === '1.1.0' && row.previous === undefined))
      assert.deepEqual(replaced.find((row: any) => row.current.manifest.id === 'team-groups').current.manifest.dependencies, artifacts[1].dependencies)
      for (const original of originals) assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'native-artifacts', original.current.digest, 'manifest.json'), 'utf8')), original.current.manifest)
      const runtime = observedTestContext('reinstalled-client'), host = new BundleHost(runtime.context, createClientInstallationServices(join(dataDir, 'native-artifacts'), join(dataDir, 'native-inventory.json')), createPluginIsolationObservation, 5000, shared.businessUrl, { nodeId: shared.nodeId, pending: true, async bind() { throw new Error('unexpected binding') } }, undefined, undefined, () => currentPlatforms)
      try { await host.restore(); assert.ok(host.components().every(component => component.health === 'healthy' && component.version === '1.1.0')) }
      finally { await host.close(); await runtime.context.fiber.dispose() }
    })
    const blocked = join(workspace, 'blocked'); await cp(live, blocked, { recursive: true })
    const nondefault = structuredClone(originals[1]); nondefault.current.manifest.id = 'nondefault-old-plugin'; nondefault.previous.manifest.id = 'nondefault-old-plugin'
    await writeFile(join(blocked, 'native-inventory.json'), JSON.stringify([...originals, nondefault]))
    await check(blocked, 'error', async (assert: Assertions) => {
      await assert.rejects(installPlanPlugins({ ...shared, dataDir: blocked, plan: plan(artifacts) }), /dependency/)
      assert.equal(await readFile(join(live, 'native-inventory.json'), 'utf8'), inventory)
      assert.equal(await readFile(join(live, 'client.env'), 'utf8'), credentials)
      assert.equal(await readFile(join(root, 'chrys/sessions/session.json'), 'utf8'), '{"keep":"conversation"}')
    })
  } finally { await rm(workspace, { recursive: true, force: true }) }
})


flowTest('installation validation keeps an existing external Chrys selection untouched while normal Core activation still starts maintenance', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-install-validation-'))
  const dataDir = join(root, 'candidate/state'), downloads = join(root, 'downloads'), external = join(root, 'existing-engine')
  const execute = promisify(execFile)
  const marker = join(external, 'invocations'), sentinel = join(external, 'sessions.json')
  const entry = join(external, process.platform === 'win32' ? 'chrys.exe' : 'chrys')
  const previous = { ICODE_PROFILE: process.env.ICODE_PROFILE, ICODE_INSTALL_ROOT: process.env.ICODE_INSTALL_ROOT, ICODE_CHRYS_BINARY: process.env.ICODE_CHRYS_BINARY, ICODE_CHRYS_HOME: process.env.ICODE_CHRYS_HOME }
  process.env.ICODE_PROFILE = 'test'
  process.env.ICODE_INSTALL_ROOT = join(root, 'candidate')
  delete process.env.ICODE_CHRYS_BINARY
  delete process.env.ICODE_CHRYS_HOME
  const shared = { downloads, businessUrl: 'http://127.0.0.1:1', nodeId: 'existing-device', pending: true }
  let records: TelemetryRecord[] = []
  const operation = bindObservedOperation(flow, () => records, { name: 'client.install.plugins', componentId: 'client-install', terminal: 'ok', checkpoints: {
    prepared: { event: 'client.install.plugins.inventory_verified', attributes: { planned: 2, components: 2 } },
  } })
  try {
    await mkdir(join(dataDir, 'plugins/agent-adapter-icode/data'), { recursive: true }); await mkdir(downloads); await mkdir(external)
    await writeFile(marker, ''); await writeFile(sentinel, 'existing conversation')
    const inspected = JSON.stringify({ version: '1.0.0', config: external, sessionRoot: external, python: process.execPath, prefix: external })
    if (process.platform === 'win32') {
      const literal = (value: string) => '@"' + value.replaceAll('"', '""') + '"'
      const source = join(external, 'ChrysProbe.cs')
      await writeFile(source, `using System; using System.IO; public class ChrysProbe { public static void Main(string[] args) { if(args.Length == 1 && args[0] == "--version") { Console.WriteLine("1.0.0"); return; } File.AppendAllText(${literal(marker)}, "called\\n"); Console.WriteLine(${literal(inspected)}); } }`)
      const quote = (value: string) => value.replaceAll("'", "''")
      await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Add-Type -Path '${quote(source)}' -OutputAssembly '${quote(entry)}' -OutputType ConsoleApplication`])
    } else {
      const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
      await writeFile(entry, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 1.0.0; exit 0; fi\nprintf 'called\\n' >> ${quote(marker)}\nprintf '%s\\n' ${quote(inspected)}\n`, { mode: 0o755 })
    }
    await writeFile(join(dataDir, 'plugins/agent-adapter-icode/data/selected-chrys.json'), JSON.stringify({ entry }))
    const chrysFile = join(downloads, 'chrys.json'), packed = await packAgentAdapterIcode('1.1.0', chrysFile), bytes = await readFile(chrysFile), digest = sha256(bytes)
    await writeFile(join(downloads, digest), bytes)
    const slowFile = await bundle(downloads, 'slow-startup', '1.0.0')
    const slow = JSON.parse(await readFile(join(downloads, slowFile.sha256), 'utf8'))
    slow.files['business.js'] = 'export const version="1.0.0"; export default async function(ctx){ await new Promise(resolve=>setTimeout(resolve,1500)); ctx.provide("slow-startup",{version,health:()=>true,call:()=>true}) }'
    const slowBytes = Buffer.from(JSON.stringify(slow)), slowDigest = sha256(slowBytes)
    await writeFile(join(downloads, slowDigest), slowBytes)
    const install = plan([{ componentId: 'agent-adapter-icode', version: '1.1.0', publisher: 'icode-teams-official', type: 'feature', hostApi: packed.manifest.hostApi, dependencies: packed.manifest.dependencies ?? [], ...(packed.manifest.startup === undefined ? {} : { startup: packed.manifest.startup }), sha256: digest, size: bytes.length, url: 'http://127.0.0.1:1/unused' }, { ...slowFile, sha256: slowDigest, size: slowBytes.length }])
    await operation.checkpoint('prepared', async (assert: Assertions) => {
      try { await operation.run(() => installPlanPlugins({ ...shared, dataDir, plan: install })) }
      finally { records = (await readFile(join(dataDir, 'install-telemetry.ndjson'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
      assert.equal(await readFile(marker, 'utf8'), '', 'the selected executable outside the candidate must never run while another plugin keeps preparation active past the maintenance timer')
      assert.equal(await readFile(sentinel, 'utf8'), 'existing conversation')
      const selected = await readFile(join(dataDir, 'plugins/agent-adapter-icode/data/selected-chrys.json'), 'utf8')
      assert.equal(JSON.parse(selected).entry, entry)
      const runtime = observedTestContext('validation-mode-check'), host = new BundleHost(runtime.context, createClientInstallationServices(join(dataDir, 'native-artifacts'), join(dataDir, 'native-inventory.json')), createPluginIsolationObservation, 5000, shared.businessUrl, undefined, 30_000, 'installation-validation')
      try {
        await host.restore()
        await assert.rejects(host.call('agent-adapter-icode', { action: 'status' }), /unavailable during installation validation/)
        await assert.rejects(host.call('agent-adapter-icode', { action: 'chrys.maintenance' }), /unavailable during installation validation/)
      }
      finally { await host.close(); await runtime.context.fiber.dispose() }
      assert.equal(await readFile(marker, 'utf8'), '')
      const normal = observedTestContext('normal-core-activation'), active = new BundleHost(normal.context, createClientInstallationServices(join(dataDir, 'native-artifacts'), join(dataDir, 'native-inventory.json')), createPluginIsolationObservation, 5000, shared.businessUrl)
      try {
        await active.restore()
        await active.call('agent-adapter-icode', { action: 'chrys.maintenance' })
        assert.match(await readFile(marker, 'utf8'), /called/, 'normal Core activation must still execute the real selected entry through its existing maintenance path')
      } finally { await active.close(); await normal.context.fiber.dispose() }
      assert.equal(await readFile(sentinel, 'utf8'), 'existing conversation')
    })
  } finally {
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await rm(root, { recursive: true, force: true })
  }
})

flowTest('cover reinstall disables retired plugins declared in the plan while preserving their data and disabled optional plugins', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-reinstall-retire-'))
  const dataDir = join(root, 'state'), downloads = join(root, 'downloads')
  const shared = { dataDir, downloads, businessUrl: 'http://127.0.0.1:1', nodeId: 'pending-device', pending: true }
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  propagation.setGlobalPropagator(new W3CTraceContextPropagator())
  const check = async (components: number, planned: number, body: (assert: Assertions) => Promise<void>) => {
    let records: TelemetryRecord[] = []
    const operation = bindObservedOperation(flow, () => records, { name: 'client.install.plugins', componentId: 'client-install', terminal: 'ok', checkpoints: {
      result: { event: 'client.install.plugins.inventory_verified', attributes: { components, planned } },
    } })
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      try { await body(assert) }
      finally { records = (await readFile(join(dataDir, 'install-telemetry.ndjson'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) }
    }))
  }
  try {
    const legacyChrys = await bundle(downloads, 'chrys-runtime', '1.0.0')
    const optionalDisabled = await bundle(downloads, 'scheduled-tasks', '1.0.0')
    const nextAdapter = await bundle(downloads, 'agent-adapter-icode', '1.0.0')
    const nextWorkflow = await bundle(downloads, 'workflow-designer', '1.0.36')
    await check(2, 2, async (assert: Assertions) => {
      const installed = await installPlanPlugins({ ...shared, plan: plan([legacyChrys, optionalDisabled]) })
      assert.equal(installed.length, 2)
    })
    const inventoryFile = join(dataDir, 'native-inventory.json')
    const rows = JSON.parse(await readFile(inventoryFile, 'utf8'))
    rows.find((row: { current?: { manifest: { id: string } } }) => row.current?.manifest.id === 'scheduled-tasks').enabled = false
    await writeFile(inventoryFile, JSON.stringify(rows))
    const legacyDataFile = join(dataDir, 'plugins/chrys-runtime/data/terminal-preference.json')
    await mkdir(join(dataDir, 'plugins/chrys-runtime/data'), { recursive: true })
    await writeFile(legacyDataFile, JSON.stringify({ terminal: 'iterm2' }))

    const reinstallPlan: ClientInstallPlan = {
      ...plan([nextAdapter, nextWorkflow]),
      retirements: [{
        componentId: 'chrys-runtime',
        host: 'core',
        action: 'disable',
        reason: 'Replaced by agent-adapter-icode; preserve installed data for migration.',
      }],
    }
    await check(4, 2, async (assert: Assertions) => {
      const installed = await installPlanPlugins({ ...shared, plan: reinstallPlan })
      const byId = new Map(installed.map(item => [item.id, item]))
      assert.equal(byId.get('chrys-runtime')?.installation?.enabled, false)
      assert.equal(byId.get('chrys-runtime')?.health, 'offline')
      assert.equal(byId.get('scheduled-tasks')?.installation?.enabled, false)
      assert.equal(byId.get('scheduled-tasks')?.health, 'offline')
      assert.equal(byId.get('agent-adapter-icode')?.installation?.enabled, true)
      assert.equal(byId.get('workflow-designer')?.installation?.enabled, true)
      assert.equal(await readFile(legacyDataFile, 'utf8'), JSON.stringify({ terminal: 'iterm2' }))
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('installPlanPlugins rejects incompatible clientHostContractVersion combinations and duplicate hostIdentity declarations', {
  category: 'unit',
  reason: 'Verifies installPlanPlugins enforces declarative Core/plugin host-contract lockstep and singleton hostIdentity uniqueness before committing native-inventory.json.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-install-host-contracts-')), downloads = join(root, 'downloads')
  await mkdir(downloads, { recursive: true })
  const shared = { downloads, businessUrl: 'http://127.0.0.1:1', nodeId: 'host-contract-node', pending: false }
  try {
    const legacyAccountRoot = join(root, 'legacy-account-check')
    const legacyAccountManifest = {
      id: 'synth-legacy-account',
      version: '1.0.0',
      hostApi: '5',
      business: 'business.js',
      contract: 'contract.js',
      sourceKind: 'teams' as const,
      pluginScope: { layer: 'platform' as const, id: 'synth-legacy-account' },
      clientInstall: { default: true, capabilities: ['account'] },
    }
    const legacyAccountBytes = Buffer.from(JSON.stringify({
      manifest: legacyAccountManifest,
      files: {
        'business.js': 'export const version="1.0.0";export default function(ctx){ctx.provide("synth-legacy-account",{version,health:()=>true,call:()=>({})})}',
        'contract.js': 'export const contract={}',
      },
    }))
    const legacyAccountDigest = sha256(legacyAccountBytes)
    await writeFile(join(downloads, legacyAccountDigest), legacyAccountBytes)
    const legacyAccountArtifact = {
      componentId: 'synth-legacy-account',
      version: '1.0.0',
      publisher: 'icode-teams-official',
      type: 'feature' as const,
      sourceKind: 'teams' as const,
      hostApi: '5',
      dependencies: [],
      url: 'http://127.0.0.1:1/unreachable',
      size: legacyAccountBytes.length,
      sha256: legacyAccountDigest,
    }
    const modernPlatforms = [
      { componentId: 'client-core', version: '2.0.0', type: 'platform' as const, hostApi: 'component-v1', supportedUiApis: [...SUPPORTED_UI_API_VERSIONS], clientHostContractVersion: 1 as const, dependencies: [], url: 'http://127.0.0.1:1/u', size: 1, sha256: '1'.repeat(64) },
      { componentId: 'client-web-gateway', version: '2.0.0', type: 'platform' as const, hostApi: 'component-v1', supportedUiApis: ['10'], clientHostContractVersion: 1 as const, dependencies: [], url: 'http://127.0.0.1:1/u', size: 1, sha256: '2'.repeat(64) },
      { componentId: 'client-ui', version: '2.0.0', type: 'platform' as const, hostApi: 'component-v1', supportedUiApis: [...SUPPORTED_UI_API_VERSIONS], dependencies: [], url: 'http://127.0.0.1:1/u', size: 1, sha256: '3'.repeat(64) },
      { componentId: 'client-installer', version: '2.0.0', type: 'platform' as const, hostApi: 'component-v1', supportedUiApis: [...SUPPORTED_UI_API_VERSIONS], dependencies: [], url: 'http://127.0.0.1:1/u', size: 1, sha256: '4'.repeat(64) },
    ]
    await checkpoint.rejects(
      installPlanPlugins({ ...shared, dataDir: legacyAccountRoot, plan: plan([...modernPlatforms, legacyAccountArtifact]) }),
      /capability 'account'.*host-identity, remote-delegation:account/,
    )

    const dupInstallRoot = join(root, 'dup-identity-install')
    const makeSynthIdArtifact = async (id: string) => {
      const m = {
        id,
        version: '1.0.0',
        hostApi: '5',
        business: 'business.js',
        contract: 'contract.js',
        sourceKind: 'teams' as const,
        pluginScope: { layer: 'platform' as const, id },
        hostOnlyActions: ['market-credential', 'content-credential'],
        hostIdentity: {
          contractVersion: 1 as const,
          statusAction: 'status',
          contentCredentialAction: 'content-credential',
          marketCredentialAction: 'market-credential',
          identityMutationActions: ['login'],
        },
      }
      const b = Buffer.from(JSON.stringify({
        manifest: m,
        files: {
          'business.js': `export const version="1.0.0";export default function(ctx){ctx.provide(${JSON.stringify(id)},{version,health:()=>true,call:()=>({})})}`,
          'contract.js': 'export const contract={}',
        },
      }))
      const d = sha256(b)
      await writeFile(join(downloads, d), b)
      return {
        componentId: id,
        version: '1.0.0',
        publisher: 'icode-teams-official',
        type: 'feature' as const,
        sourceKind: 'teams' as const,
        hostApi: '5',
        hostContracts: derivePluginHostContracts(m),
        dependencies: [],
        url: 'http://127.0.0.1:1/unreachable',
        size: b.length,
        sha256: d,
      }
    }
    const idOne = await makeSynthIdArtifact('synth-id-one')
    const idTwo = await makeSynthIdArtifact('synth-id-two')
    await checkpoint.rejects(
      installPlanPlugins({ ...shared, dataDir: dupInstallRoot, plan: plan([idOne, idTwo]) }),
      (error: unknown) => (error as { code?: string }).code === 'DUPLICATE_HOST_IDENTITY',
    )
  } finally { await rm(root, { recursive: true, force: true }) }
})
