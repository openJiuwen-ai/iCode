// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createClientInstallPlan } from '../../../../applications/deployment/src/runtime/client-installation-selection.js'
import { resolveEnvironmentPlugins } from '../../../../applications/deployment/src/environment-plugins.js'
import { localOperation } from '../../../support/applications/deployment/local-operation-flow.js'
import { flowTest, caseTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { checkpoint } from '../../../../../engineering/testing/flow-test.js'
import { checkedClientInstallPolicy, clientBootstrapContract, clientInstallPlatforms, hasValidClientBootstrapPlatforms, hasValidClientRuntimePlatforms } from '../../../../../engineering/release/contracts/client-install.js'

import type { PlatformBom, ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import { installArtifactRelease, releaseInstallArtifact, type InstallArtifact } from '../../../../../framework/client/installation/src/install-plan.js'

const digest = 'a'.repeat(64)
const policy = { default: true, platforms: clientInstallPlatforms, capabilities: ['login'] }
const release = (componentId: string, version = '1.0.0', changes: Partial<ReleaseManifest> = {}): ReleaseManifest => ({
  componentId, version, type: 'feature', publisher: 'icode-teams-official', hostApi: '5', size: 42, sha256: digest,
  artifact: `https://archive.example/artifacts/sha256/${digest}`, clientInstall: { ...policy, platforms: [...policy.platforms] }, ...changes,
})
const bom: PlatformBom = { product: 'icode-teams-client', version: '1.0.0', components: clientPlatformIds.map(componentId => ({ componentId, version: '1.0.0' })),
  bootstrap: { hostApis: ['4', '5'], requiredCapabilities: ['login'], requiredRuntimes: [] } }
const bases = clientPlatformIds.map(id => release(id, '1.0.0', { type: 'platform', hostApi: 'component-v1', clientInstall: undefined }))
const engine: InstallArtifact = { componentId: 'chrys-engine', version: '2.0.0', type: 'runtime', dependencies: [], size: 500, sha256: digest, url: `https://archive.example/artifacts/sha256/${digest}` }
const input = (plugins: ReleaseManifest[]) => ({ environment: 'test' as const, platform: 'linux-x64' as const, version: bom.version, bootstrap: structuredClone(bom.bootstrap!), releases: [...bases, ...plugins], runtimes: [] as InstallArtifact[], defaultComponentIds: [...new Set(plugins.map(item => item.componentId))], disabledComponentIds: [] as string[] })

caseTest('client platform sets admit only complete current and historically published combinations', {
  category: 'unit', reason: 'The two archive readers must preserve frozen three- and four-platform releases without allowing partial Intel Mac releases.',
}, () => {
  const legacy = ['darwin-arm64', 'linux-x64', 'win32-x64']
  const previous = [...legacy, 'linux-arm64']
  const current = ['darwin-x64', ...previous]
  checkpoint.deepEqual([...clientInstallPlatforms].sort(), [...current].sort())
  for (const valid of [hasValidClientBootstrapPlatforms, hasValidClientRuntimePlatforms]) {
    for (const platforms of [legacy, previous, current]) checkpoint.ok(valid(platforms))
    for (const platforms of [[...legacy, 'darwin-x64'], [...previous, 'linux-x64'], [...previous, 'darwin-ia32'], current.slice(0, -2)]) {
      checkpoint.equal(valid(platforms), false)
    }
  }
})

caseTest('portable plugin policies survive publication, installation and reinstall without freezing a platform list', {
  category: 'unit', reason: 'Checks the release description and plan selection for old and new client policy shapes.',
}, async () => {
  const { describePlugin } = await import('../../../../../engineering/release/plugin-release.js')
  const portable = { default: true, capabilities: ['login'] }
  const manifest = { id: 'login', version: '1.0.0', hostApi: '5', clientInstall: portable }
  const { artifact, publisher } = release('login')
  const plugin = describePlugin(Buffer.from(JSON.stringify({ manifest, files: {} })), { artifact, publisher })
  checkpoint.deepEqual(plugin.clientInstall, portable)
  const unlisted = release('unlisted', '1.0.0', { clientInstall: undefined })
  const restricted = release('restricted', '1.0.0', { clientInstall: { default: true, capabilities: [], platforms: ['linux-x64'] } })
  const installed = [{ componentId: 'login', version: plugin.version, enabled: true, dependencies: [] }]
  for (const platform of clientInstallPlatforms) {
    const request = { ...input([plugin, unlisted, restricted]), platform }
    const plan = await createClientInstallPlan(request)
    checkpoint.equal(plan.artifacts.some(item => item.componentId === 'unlisted'), false)
    checkpoint.equal(plan.artifacts.some(item => item.componentId === 'restricted'), platform === 'linux-x64')
    for (const result of [plan, await createClientInstallPlan({ ...request, installed })]) {
      const selected = result.artifacts.find(item => item.componentId === plugin.componentId)!
      checkpoint.deepEqual(installArtifactRelease(selected).clientInstall, portable)
    }
  }
  const dependent = { ...plugin, dependencies: [{ componentId: restricted.componentId, range: '>=1.0.0 <2.0.0-0' }] }
  await checkpoint.rejects(createClientInstallPlan({ ...input([dependent, restricted]), platform: 'linux-arm64' }), /incompatible install dependency: restricted/)
  for (const platforms of [[], ['linux-x64', 'linux-x64'], ['unknown'], null, 'linux-x64', undefined]) {
    checkpoint.throws(() => checkedClientInstallPolicy({ ...portable, platforms }), /invalid client install policy/)
  }
  for (const invalid of [{ default: true }, { capabilities: [] }, { ...portable, unexpected: true }]) {
    checkpoint.throws(() => checkedClientInstallPolicy(invalid), /invalid client install policy/)
  }
})

caseTest('published bootstrap contract includes the configured client configuration plugin on every supported platform', {
  category: 'unit', reason: 'Exercises real default installation planning against the first-party plugin manifest and the contract written into published bootstrap metadata.',
}, async () => {
  const manifest = JSON.parse(await readFile(new URL('../../../../../business/foundation/client-configuration/manifest.json', import.meta.url), 'utf8')).client
  const providers = clientBootstrapContract.requiredCapabilities.map(capability => release(capability === 'account' ? 'account-access' : `provider-${capability}`, '1.0.0', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [capability] },
  }))
  const configuration = release(manifest.id, '1.0.0', { hostApi: manifest.hostApi, clientInstall: manifest.clientInstall, dependencies: manifest.dependencies, sourceKind: 'teams' })
  for (const environment of ['test', 'prod'] as const) for (const platform of policy.platforms) {
    const plan = await createClientInstallPlan({ ...input([...providers, configuration]), environment, platform, bootstrap: structuredClone(clientBootstrapContract) })
    const installed = plan.artifacts.find(item => item.componentId === manifest.id)
    checkpoint.ok(installed, `${environment}/${platform} must include its configured default client configuration plugin`)
    checkpoint.equal(installed.hostApi, manifest.hostApi)
    checkpoint.equal(installed.sha256, configuration.sha256)
  }
})

caseTest('one immutable catalog yields different environment defaults and rejects disabled dependencies without consulting source defaults', { category: 'unit', reason: 'Exercise actual install planning with the same release bytes under independent environment choices.' }, async () => {
  const login = release('login'), optional = release('optional', '1.0.0', { clientInstall: { ...policy, default: false, platforms: [...policy.platforms], capabilities: [] } })
  const request = input([login, optional])
  const minimal = await createClientInstallPlan({ ...request, defaultComponentIds: ['login'] })
  const extended = await createClientInstallPlan({ ...request, defaultComponentIds: ['login', 'optional'] })
  checkpoint.equal(minimal.artifacts.some(item => item.componentId === 'optional'), false)
  checkpoint.equal(extended.artifacts.some(item => item.componentId === 'optional'), true)
  checkpoint.notEqual(minimal.planId, extended.planId)
  await checkpoint.rejects(createClientInstallPlan({ ...request, defaultComponentIds: [] }), /required install capability missing/)
  const dependent = { ...login, dependencies: [{ componentId: 'optional', range: '>=1.0.0 <2.0.0-0' }] }
  await checkpoint.rejects(createClientInstallPlan({ ...input([dependent, optional]), defaultComponentIds: ['login'], disabledComponentIds: ['optional'] }), /disabled by environment: optional/)
  const installed = [login, optional].map(item => ({ componentId: item.componentId, version: item.version, enabled: item.componentId === 'login', dependencies: [] }))
  const preserved = await createClientInstallPlan({ ...request, installed })
  checkpoint.equal(preserved.artifacts.some(item => item.componentId === 'optional'), false)
  await checkpoint.rejects(createClientInstallPlan({ ...request, installed, disabledComponentIds: ['login'] }), /retains an environment-disabled plugin/)
})

caseTest('installation binds plugin UI requirements to each selected platform artifact capability', { category: 'unit', reason: 'Exercises actual install planning and Release round-trip with independently published plugin and platform versions.' }, async () => {
  const request = input([release('login', '8.1.0', { uiApi: '5' })])
  request.releases = request.releases.map(item => ['client-core', 'client-ui', 'client-installer'].includes(item.componentId) ? { ...item, supportedUiApis: ['2', '3', '4', '5'] } : item)
  const plan = await createClientInstallPlan(request)
  checkpoint.equal(plan.artifacts.find(item => item.componentId === 'login')!.uiApi, '5')
  checkpoint.deepEqual(installArtifactRelease(plan.artifacts.find(item => item.componentId === 'client-ui')!).supportedUiApis, ['2', '3', '4', '5'])
  for (const componentId of ['client-core', 'client-ui', 'client-installer']) {
    await checkpoint.rejects(createClientInstallPlan({ ...request, releases: request.releases.map(item => item.componentId === componentId ? { ...item, supportedUiApis: undefined } : item) }), /does not declare support/)
    await checkpoint.rejects(createClientInstallPlan({ ...request, releases: request.releases.map(item => item.componentId === componentId ? { ...item, supportedUiApis: ['4'] } : item) }), /does not declare support/)
  }
  const changed = await createClientInstallPlan({ ...request, releases: request.releases.map(item => item.componentId === 'client-ui' ? { ...item, supportedUiApis: ['4', '5'] } : item) })
  checkpoint.notEqual(changed.planId, plan.planId)
})

caseTest('install plan uses explicit environment defaults, freezes exact versions and validates preselected versions, platform and host', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const request = input([
    release('renamed-login', '1.0.0-rc.1'), release('renamed-login'), release('renamed-login', '1.1.0-test.1'),
    release('server', '9.0.0', { businessScope: { id: 'server', name: 'server', owner: 'official', role: 'server' } }),
    release('future-host', '9.0.0', { hostApi: '99' }),
    release('optional', '9.0.0', { clientInstall: { ...policy, default: false, platforms: [...policy.platforms] } }),
    release('windows-only', '9.0.0', { clientInstall: { ...policy, platforms: ['win32-x64'] } }),
  ])
  const plan = await createClientInstallPlan(request)
  checkpoint.deepEqual(plan.artifacts.map(item => item.componentId), [...clientPlatformIds, 'renamed-login', 'optional'].sort())
  checkpoint.equal(plan.artifacts.find(item => item.componentId === 'renamed-login')!.version, '1.1.0-test.1')
  const prod = await createClientInstallPlan({ ...request, environment: 'prod' })
  checkpoint.equal(prod.artifacts.find(item => item.componentId === 'renamed-login')!.version, '1.1.0-test.1')
  checkpoint.equal((await createClientInstallPlan({ ...request, environment: 'prod', version: '1.1.0-test.1' })).version, '1.1.0-test.1')
  checkpoint.equal((await createClientInstallPlan({ ...request, releases: [...request.releases].reverse() })).planId, plan.planId)
  checkpoint.equal(plan.artifacts[0]!.sha256, digest)
})

caseTest('generic installation planning includes every explicit runtime and validates the final required-runtime closure', { category: 'unit', reason: 'Exercises runtime artifact selection and rejection without installing or associating any engine.' }, async () => {
  for (const componentId of ['chrys-engine', 'another-engine']) {
    const runtime = { ...structuredClone(engine), componentId }
    const request = { ...input([release('login')]), runtimes: [runtime], bootstrap: { ...bom.bootstrap!, requiredRuntimes: [componentId] } }
    const plan = await createClientInstallPlan(request)
    checkpoint.deepEqual(plan.artifacts.filter(item => item.type === 'runtime'), [runtime])
    const changed = await createClientInstallPlan({ ...request, runtimes: [{ ...runtime, sha256: 'b'.repeat(64) }] })
    checkpoint.notEqual(changed.planId, plan.planId)
    await checkpoint.rejects(createClientInstallPlan({ ...request, runtimes: [] }), /required install runtime missing/)
    await checkpoint.rejects(createClientInstallPlan({ ...request, runtimes: [{ ...runtime, type: 'platform' }] }), /invalid install runtime/)
    await checkpoint.rejects(createClientInstallPlan({ ...request, runtimes: [{ ...runtime, sha256: 'broken' }] }), /invalid install artifact/)
    await checkpoint.rejects(createClientInstallPlan({ ...request, runtimes: [runtime, runtime] }), /invalid install runtime/)
    await checkpoint.rejects(createClientInstallPlan({ ...request, environment: 'prod', runtimes: [{ ...runtime, version: 'not-semver' }] }), /invalid release version/)
  }
  const request = input([release('login')])
  await checkpoint.rejects(createClientInstallPlan({ ...request, bootstrap: { ...request.bootstrap, requiredRuntimes: ['login'] } }), /required install runtime missing: login/)
  checkpoint.equal((await createClientInstallPlan(request)).artifacts.some(item => item.type === 'runtime'), false)
})

caseTest('platform versions come from the complete catalog and invalid latest releases cannot select older packages', { category: 'unit', reason: 'Validates catalog selection and explicit rejection without executing an installation.' }, async () => {
  const request = input([release('login')])
  const ui = release('client-ui', '1.1.0-test.1', { type: 'platform', hostApi: 'component-v1', clientInstall: undefined })
  request.releases.push(ui)
  const first = await createClientInstallPlan(request)
  checkpoint.equal(first.artifacts.find(item => item.componentId === 'client-ui')!.version, ui.version)
  checkpoint.equal((await createClientInstallPlan({ ...request, environment: 'prod' })).artifacts.find(item => item.componentId === 'client-ui')!.version, ui.version)
  request.releases.push({ ...ui, version: '1.2.0-test.1', sha256: 'broken' })
  await checkpoint.rejects(createClientInstallPlan(request), /invalid install artifact/)
  checkpoint.equal(first.artifacts.find(item => item.componentId === 'client-ui')!.version, ui.version)
  await checkpoint.rejects(createClientInstallPlan({ ...request, releases: request.releases.filter(item => item.componentId !== 'client-ui') }), /platform component missing/)
  await checkpoint.rejects(createClientInstallPlan({ ...input([release('login')]), releases: [...bases, release('login'), { ...ui, type: 'feature' }] }), /platform component type/)
  await checkpoint.rejects(createClientInstallPlan(input([release('login', '1.0.0', { dependencies: [{ componentId: 'client-ui', range: ">=0.9.0 <1.0.0-0" }] })])), /requires client-ui@>=0.9.0.*selected 1.0.0/)
})

caseTest('install plan freezes compatible nondefault dependencies and rejects conflict, cycles and missing required capabilities', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  const root = release('login', '1.0.0', { dependencies: [{ componentId: 'library', range: ">=1.0.0 <2.0.0-0" }] })
  const library = release('library', '1.0.0', { clientInstall: { default: false, platforms: ['linux-x64'], capabilities: [] } })
  checkpoint.ok((await createClientInstallPlan(input([root, library]))).artifacts.some(item => item.componentId === 'library'))
  await checkpoint.rejects(createClientInstallPlan(input([root])), /dependency missing/)
  await checkpoint.rejects(createClientInstallPlan(input([root, library, release('library', '2.0.0')])), /requires library@>=1.0.0.*selected 2.0.0/)
  await checkpoint.rejects(createClientInstallPlan(input([root, { ...library, dependencies: [{ componentId: 'login', range: ">=1.0.0 <2.0.0-0" }] }])), /dependency cycle/)
  await checkpoint.rejects(createClientInstallPlan(input([])), /required install capability missing/)
  checkpoint.equal((await createClientInstallPlan({ ...input([release('login')]), runtimes: [] })).artifacts.some(item => item.componentId === 'chrys-engine'), false)
})

caseTest('preselected install closure retains exact prerelease dependencies and runtimes in both profiles', { category: 'unit', reason: 'Exercises deployment policy at the producer boundary; local installation only validates the resulting frozen artifacts.' }, async () => {
  const root = release('login', '1.0.0', { dependencies: [{ componentId: 'library', range: '>=1.0.0-0 <2.0.0-0' }] })
  const library = release('library', '1.0.0-test.1', { clientInstall: { default: false, platforms: ['linux-x64'], capabilities: [] } })
  checkpoint.equal((await createClientInstallPlan(input([root, library]))).artifacts.find(item => item.componentId === 'library')!.version, library.version)
  checkpoint.equal((await createClientInstallPlan({ ...input([root, library]), environment: 'prod' })).artifacts.find(item => item.componentId === 'library')!.version, library.version)
  const runtime = { ...engine, componentId: 'required-runtime', version: '1.0.0-test.1' }
  const request = { ...input([release('login')]), runtimes: [runtime] }
  checkpoint.equal((await createClientInstallPlan(request)).artifacts.find(item => item.componentId === runtime.componentId)!.version, runtime.version)
  checkpoint.equal((await createClientInstallPlan({ ...request, environment: 'prod' })).artifacts.find(item => item.componentId === runtime.componentId)!.version, runtime.version)
  await checkpoint.rejects(createClientInstallPlan({ ...request, runtimes: [{ ...runtime, sha256: 'broken' }] }), /invalid install artifact/)
})

caseTest('install plan preserves frozen Service requirements without treating Service releases as client artifacts', { category: 'unit', reason: 'Validates the host boundary of the installation closure.' }, async () => {
  const dependency = { componentId: 'account-access-server', range: '>=1.0.0-0 <2.0.0-0', host: 'service' as const }
  const plan = await createClientInstallPlan(input([release('login', '1.0.0', { dependencies: [dependency] })]))
  checkpoint.deepEqual(plan.artifacts.find(item => item.componentId === 'login')!.dependencies, [dependency])
  checkpoint.equal(plan.artifacts.some(item => item.componentId === dependency.componentId), false)
})

caseTest('optional installation dependencies preserve actions and validate any selected peer', { category: 'unit', reason: 'An optional peer cannot expand installation or weaken a deliberately selected provider.' }, async () => {
  const dependency = { componentId: 'library', range: '>=1.0.0 <2.0.0-0', optional: true as const, actions: ['template.read'] }
  const root = release('login', '1.0.0', { dependencies: [dependency] })
  const library = release('library', '1.0.0', { clientInstall: { default: false, platforms: ['linux-x64'], capabilities: [] } })
  const absent = await createClientInstallPlan({ ...input([root, library]), defaultComponentIds: ['login'] })
  checkpoint.equal(absent.artifacts.some(item => item.componentId === 'library'), false)
  checkpoint.deepEqual(absent.artifacts.find(item => item.componentId === 'login')!.dependencies, [dependency])
  const selected = await createClientInstallPlan({ ...input([root, library]), defaultComponentIds: ['login', 'library'] })
  checkpoint.equal(selected.artifacts.some(item => item.componentId === 'library'), true)
  await checkpoint.rejects(createClientInstallPlan({ ...input([root, { ...library, version: '2.0.0' }]), defaultComponentIds: ['login', 'library'] }), /requires library|incompatible optional dependency/)
})

caseTest('invalid selected metadata cannot masquerade as a successful partial plan', { category: 'unit', reason: 'Isolated calculation, validation or static contract; no runtime business flow is exercised.' }, async () => {
  for (const patch of [{ size: undefined }, { size: -1 }, { sha256: 'bad' }, { artifact: 'http://untrusted.example/archive' }]) {
    await checkpoint.rejects(createClientInstallPlan(input([release('login', '1.0.0', patch)])))
  }
  await checkpoint.rejects(createClientInstallPlan(input([release('login', '1.0.0', { clientInstall: { ...policy, platforms: [] } })])), /invalid client install policy/)
  await checkpoint.rejects(createClientInstallPlan(input([release('login', '1.0.0', { publisher: 'untrusted' })])), /required install capability missing/)
  await checkpoint.rejects(createClientInstallPlan(input([release('login'), release('login')])), /duplicate install release/)
})

import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archiveClientArtifact } from '../../../../../engineering/release/archive-client-artifact.js'
import { clientArchiveUrl } from '../../../../../engineering/release/src/artifact-archive.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'

flowTest('public client archive is immutable, validates bytes and produces a nonexpiring digest address', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-public-client-'))
  const directory = join(root, 'artifacts')
  try {
    const bytes = Buffer.from('official client')
    const digest = sha256(bytes)
    await Promise.all([0, 1].map(() => localOperation(flow, root, 'client.artifact.archive', 'ok', async (assert: Assertions) => {
      await archiveClientArtifact(directory, bytes, digest)
      assert.deepEqual(await readFile(join(directory, digest)), bytes)
      assert.equal(clientArchiveUrl('https://archive.example', digest), `https://archive.example/client-artifacts/sha256/${digest}`)
      assert.throws(() => clientArchiveUrl('https://archive.example', '../secret'), /invalid client artifact digest/)
    }, { sha256: digest, size: bytes.length }, 'client.artifact.archived')))
    await localOperation(flow, root, 'client.artifact.archive', 'error', async (assert: Assertions) => {
      assert.deepEqual(await readdir(directory), [digest])
      await assert.rejects(archiveClientArtifact(directory, Buffer.from('changed'), digest), /sha256 mismatch/)
    })
    await writeFile(join(directory, digest), 'corrupt')
    await localOperation(flow, root, 'client.artifact.archive', 'error', async (assert: Assertions) => {
      await assert.rejects(archiveClientArtifact(directory, bytes, digest), /corrupt public client artifact/)
      assert.deepEqual(await readdir(directory), [digest])
    })
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('installation freezes source and platform metadata into the plan identity and rejects malformed values', { category: 'unit', reason: 'Validates frozen installation metadata without executing plugins.' }, async () => {
  const plugin = release('login', '1.0.0', { sourceKind: 'teams', runtimePlatform: 'linux-x64' })
  const plan = await createClientInstallPlan(input([plugin]))
  const artifact = plan.artifacts.find(item => item.componentId === 'login')!
  checkpoint.equal(artifact.sourceKind, 'teams')
  checkpoint.equal(artifact.runtimePlatform, 'linux-x64')
  for (const patch of [{ sourceKind: 'third-party' as const }, { runtimePlatform: undefined }]) {
    checkpoint.notEqual((await createClientInstallPlan(input([{ ...plugin, ...patch }]))).planId, plan.planId)
  }
  await checkpoint.rejects(createClientInstallPlan(input([{ ...plugin, runtimePlatform: 'darwin-arm64' }])), /incompatible install runtime platform/)
  for (const patch of [{ sourceKind: 'unknown' }, { runtimePlatform: 'invalid' }]) {
    await checkpoint.rejects(createClientInstallPlan(input([{ ...plugin, ...patch } as ReleaseManifest])), /invalid install artifact/)
  }
})

caseTest('installation transport preserves the complete release description without a second field list', { category: 'unit', reason: 'Pure release description transport and identity conversion.' }, () => {
  const published = release('login', '1.0.0', { dependencies: [], sourceKind: 'teams', source: { ref: 'main', commit: 'a'.repeat(40) }, builtAt: '2026-09-20T00:00:00Z', businessScope: { id: 'account', role: 'client' } })
  checkpoint.deepEqual(installArtifactRelease(releaseInstallArtifact(published)), published)
  checkpoint.throws(() => installArtifactRelease({ ...releaseInstallArtifact(published), publisher: undefined }), /no release metadata/)
})

caseTest('reinstall automatically updates an optional plugin to a compatible published combination without downgrading it', { category: 'unit', reason: 'Exercises the installation planner with existing optional membership and declared constraints before execution.' }, async () => {
  const old = release('optional', '1.0.0', { clientInstall: { default: false, platforms: ['linux-x64'], capabilities: [] }, dependencies: [{ componentId: 'client-ui', range: '>=1.0.0 <2.0.0-0' }] })
  const next = release('optional', '2.0.0', { ...old, version: '2.0.0', dependencies: [{ componentId: 'client-ui', range: '>=2.0.0 <3.0.0-0' }] })
  const request = input([release('login'), old, next])
  request.releases.push(release('client-ui', '2.0.0', { type: 'platform', hostApi: 'component-v1', clientInstall: undefined }))
  const installed = [{ componentId: old.componentId, version: old.version, enabled: true, dependencies: old.dependencies! }, { componentId: 'login', version: '1.0.0', enabled: true, dependencies: [] }]
  const selected = await createClientInstallPlan({ ...request, installed })
  checkpoint.equal(selected.artifacts.find(item => item.componentId === 'client-ui')!.version, '2.0.0')
  checkpoint.equal(selected.artifacts.find(item => item.componentId === 'optional')!.version, '2.0.0')
  const retained = await createClientInstallPlan({ ...request, releases: request.releases.filter(item => item !== next), installed })
  checkpoint.equal(retained.artifacts.find(item => item.componentId === 'client-ui')!.version, '1.0.0')
  checkpoint.equal(retained.artifacts.find(item => item.componentId === 'optional')!.version, '1.0.0')
  await checkpoint.rejects(createClientInstallPlan({ ...request, releases: request.releases.filter(item => item !== next), installed: [{ ...installed[0]!, version: '2.0.0' }] }), /no compatible reinstall/)
})

caseTest('reinstall preserves unpublished optional constraints and rejects genuine conflicts and dependency cycles', { category: 'unit', reason: 'Tests declaration-based compatible selection with retained local membership; no installation fallback is executed.' }, async () => {
  const request = input([release('login')])
  request.releases.push(release('client-ui', '2.0.0', { type: 'platform', hostApi: 'component-v1', clientInstall: undefined }))
  const installed = [{ componentId: 'local-plugin', version: '1.0.0', enabled: true, dependencies: [{ componentId: 'client-ui', range: '>=1.0.0 <2.0.0-0' }] }, { componentId: 'login', version: '1.0.0', enabled: true, dependencies: [] }]
  const selected = await createClientInstallPlan({ ...request, installed })
  checkpoint.equal(selected.artifacts.find(item => item.componentId === 'client-ui')!.version, '1.0.0')
  checkpoint.equal(selected.artifacts.some(item => item.componentId === 'local-plugin'), false)
  checkpoint.equal((await createClientInstallPlan({ ...request, installed: [{ ...installed[0]!, enabled: false }, installed[1]!] })).artifacts.find(item => item.componentId === 'client-ui')!.version, '2.0.0')
  await checkpoint.rejects(createClientInstallPlan({ ...request, installed: [...installed, { componentId: 'client-ui', version: '2.0.0', enabled: true, dependencies: [] }] }), /no compatible reinstall|dependency conflict/)
  const cycle = input([release('login', '1.0.0', { dependencies: [{ componentId: 'library', range: '>=1.0.0 <2.0.0-0' }] }), release('library', '1.0.0', { clientInstall: { ...policy, default: false, platforms: [...policy.platforms] }, dependencies: [{ componentId: 'login', range: '>=1.0.0 <2.0.0-0' }] })])
  await checkpoint.rejects(createClientInstallPlan({ ...cycle, installed: [{ componentId: 'login', version: '1.0.0', enabled: true, dependencies: [] }] }), /cycle/)
})

caseTest('reinstall preserves disabled membership and refuses dependencies that would reactivate it', { category: 'unit', reason: 'Checks compatible version selection against the saved enablement contract before downloads or installation.' }, async () => {
  const old = release('login')
  const next = release('login', '1.1.0', { dependencies: [{ componentId: 'optional', range: '>=1.0.0 <2.0.0-0' }] })
  const optional = release('optional', '1.0.0', { clientInstall: { ...policy, default: false, platforms: [...policy.platforms], capabilities: [] } })
  const installed = [...bases, old, optional].map(item => ({ componentId: item.componentId, version: item.version, enabled: item !== optional, dependencies: item.dependencies ?? [] }))
  const selected = await createClientInstallPlan({ ...input([old, next, optional]), installed })
  checkpoint.equal(selected.artifacts.find(item => item.componentId === 'login')!.version, old.version)
  checkpoint.equal(selected.artifacts.some(item => item.componentId === optional.componentId), false)
  await checkpoint.rejects(createClientInstallPlan({ ...input([next, optional]), installed }), /dependency is disabled: optional/)
  const newlyDefault = { ...optional, clientInstall: { ...optional.clientInstall!, default: true } }
  const preserved = await createClientInstallPlan({ ...input([old, newlyDefault]), installed })
  checkpoint.equal(preserved.artifacts.some(item => item.componentId === optional.componentId), false)
})

caseTest('reinstall validates unpublished enabled plugin UI requirements against the selected platforms', { category: 'unit', reason: 'Reproduces retention of a local UI API 5 plugin that has no catalog candidate and therefore no downloaded plan artifact.' }, async () => {
  const request = input([release('login')])
  const retained = { componentId: 'local-ui', version: '9.0.0', enabled: true, dependencies: [], hostApi: '5', uiApi: '5' }
  await checkpoint.rejects(createClientInstallPlan({ ...request, installed: [retained, { componentId: 'login', version: '1.0.0', enabled: true, dependencies: [] }] }), /local-ui@9.0.0 requires UI API 5.*does not declare support/)
  const supported = { ...request, releases: request.releases.map(item => ['client-core', 'client-ui', 'client-installer'].includes(item.componentId) ? { ...item, supportedUiApis: ['4', '5'] } : item) }
  const selected = await createClientInstallPlan({ ...supported, installed: [retained, { componentId: 'login', version: '1.0.0', enabled: true, dependencies: [] }] })
  checkpoint.equal(selected.artifacts.some(item => item.componentId === 'local-ui'), false)
  for (const componentId of ['client-core', 'client-ui', 'client-installer']) await checkpoint.rejects(createClientInstallPlan({ ...supported,
    releases: supported.releases.map(item => item.componentId === componentId ? { ...item, supportedUiApis: ['4'] } : item), installed: [retained, { componentId: 'login', version: '1.0.0', enabled: true, dependencies: [] }] }), /does not declare support/)
  await checkpoint.rejects(createClientInstallPlan({ ...supported, installed: [{ componentId: 'login', version: '1.0.0', enabled: true, dependencies: [] }, { ...retained, hostApi: undefined }] }), /invalid release UI API/)
  await checkpoint.rejects(createClientInstallPlan({ ...supported, installed: [{ componentId: 'login', version: '1.0.0', enabled: true, dependencies: [] }, { ...retained, uiApi: 'future' }] }), /invalid release UI API/)
  await checkpoint.doesNotReject(createClientInstallPlan({ ...request, installed: [{ componentId: 'login', version: '1.0.0', enabled: true, dependencies: [] }, { ...retained, enabled: false }] }))
})

caseTest('agent-management default policy and reinstall resolve manifest-declared agent-resources dependency dynamically', {
  category: 'unit',
  reason: 'Verifies companion resolution is driven by manifest dependencies rather than hardcoded plugin maps.',
}, async () => {
  const dynamicCatalog = [
    { id: 'account-access', client: 'account-access', service: 'account-access-server' },
    { id: 'agent-management', client: 'agent-management', dependencies: ['agent-resources'] },
    { id: 'agent-resources', client: 'agent-resources', service: 'agent-resources-server' },
  ]
  const resolved = resolveEnvironmentPlugins({
    disabled: [],
    config: {},
  }, dynamicCatalog)
  checkpoint.deepEqual(resolved.policy.disabled, [])
  checkpoint.ok(resolved.defaultClientComponents.includes('agent-resources'))
  checkpoint.ok(resolved.defaultServiceComponents.includes('agent-resources-server'))
  checkpoint.throws(
    () => resolveEnvironmentPlugins({ disabled: ['agent-resources'], config: {} }, dynamicCatalog),
    /cannot be disabled/,
  )
  checkpoint.throws(
    () => resolveEnvironmentPlugins({ defaults: ['account-access'], disabled: [], config: {} } as unknown as { disabled: string[]; config: Record<string, never> }, dynamicCatalog),
    /plugins\.defaults is removed/,
  )

  const account = release('account-access', '1.0.0', { clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: ['login'] } })
  const agentManagement = release('agent-management', '1.0.0', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] },
    dependencies: [{ componentId: 'agent-resources', range: '>=1.0.0 <2.0.0-0', optional: true }],
  })
  const agentResources = release('agent-resources', '1.0.0', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] },
  })
  const freshPlan = await createClientInstallPlan({
    ...input([account, agentManagement, agentResources]),
    defaultComponentIds: resolved.defaultClientComponents,
  })
  checkpoint.ok(freshPlan.artifacts.some(item => item.componentId === 'agent-resources'))

  const installedMissingResources = [
    { componentId: 'account-access', version: '1.0.0', enabled: true, dependencies: [] },
    { componentId: 'agent-management', version: '1.0.0', enabled: true, dependencies: [] },
  ]
  const requiredAgentManagement = release('agent-management', '1.0.0', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] },
    dependencies: [{ componentId: 'agent-resources', range: '>=1.0.0 <2.0.0-0' }],
  })
  const healedPlan = await createClientInstallPlan({
    ...input([account, requiredAgentManagement, agentResources]),
    installed: installedMissingResources,
  })
  checkpoint.ok(healedPlan.artifacts.some(item => item.componentId === 'agent-resources'))

  const disabledResourcesPlan = await createClientInstallPlan({
    ...input([account, agentManagement, agentResources]),
    installed: [
      ...installedMissingResources,
      { componentId: 'agent-resources', version: '1.0.0', enabled: false, dependencies: [] },
    ],
  })
  checkpoint.equal(disabledResourcesPlan.artifacts.some(item => item.componentId === 'agent-resources'), false)
})

caseTest('project-management default policy and reinstall allow disabling decoupled optional plugins without companion conflicts', {
  category: 'unit',
  reason: 'Verifies project-testing, project-architecture and environment-management are decoupled from project-management and can be explicitly disabled without companion conflicts.',
}, async () => {
  const decoupledCatalog = [
    { id: 'account-access', client: 'account-access', service: 'account-access-server' },
    { id: 'project-management', client: 'project-management', service: 'project-management-server' },
    { id: 'team-collaboration', client: 'team-collaboration', service: 'team-collaboration-server' },
    { id: 'data-platform', client: 'data-platform', service: 'data-platform-server' },
    { id: 'project-architecture', client: 'project-architecture', service: 'project-architecture-server', dependencies: ['project-management'] },
    { id: 'project-testing', client: 'project-testing', service: 'project-testing-server', dependencies: ['project-management'] },
    { id: 'environment-management', client: 'environment-management', service: 'environment-management-server' },
  ]
  const decoupled = resolveEnvironmentPlugins({
    disabled: ['project-architecture', 'project-testing', 'environment-management'],
    config: {},
  }, decoupledCatalog)
  checkpoint.deepEqual(decoupled.policy.disabled, ['project-architecture', 'project-testing', 'environment-management'])
  checkpoint.ok(decoupled.defaultClientComponents.includes('project-management'))
  checkpoint.ok(decoupled.defaultClientComponents.includes('team-collaboration'))
  checkpoint.ok(decoupled.defaultClientComponents.includes('data-platform'))
  checkpoint.equal(decoupled.defaultClientComponents.includes('project-architecture'), false)
  checkpoint.equal(decoupled.defaultClientComponents.includes('project-testing'), false)
  checkpoint.equal(decoupled.defaultClientComponents.includes('environment-management'), false)
  checkpoint.ok(decoupled.disabledComponents.includes('project-architecture'))
  checkpoint.ok(decoupled.disabledComponents.includes('project-architecture-server'))
  checkpoint.ok(decoupled.disabledComponents.includes('project-testing'))
  checkpoint.ok(decoupled.disabledComponents.includes('project-testing-server'))
  checkpoint.ok(decoupled.disabledComponents.includes('environment-management'))
  checkpoint.ok(decoupled.disabledComponents.includes('environment-management-server'))

  const account = release('account-access', '1.0.0', { clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: ['login'] } })
  const projectManagement = release('project-management', '1.0.0', { clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] } })
  const projectTesting = release('project-testing', '1.0.1', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] },
    dependencies: [{ componentId: 'project-management', range: '>=1.0.0-0 <2.0.0-0' }],
  })
  const projectArchitecture = release('project-architecture', '1.0.1', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] },
    dependencies: [{ componentId: 'project-management', range: '>=1.0.0-0 <2.0.0-0' }],
  })
  const freshPlan = await createClientInstallPlan({
    ...input([account, projectManagement, projectTesting, projectArchitecture]),
    defaultComponentIds: ['account-access', 'project-management'],
    disabledComponentIds: decoupled.disabledComponents,
  })
  checkpoint.equal(freshPlan.artifacts.some(item => item.componentId === 'project-testing'), false)
  checkpoint.equal(freshPlan.artifacts.some(item => item.componentId === 'project-architecture'), false)

  const installedWithoutOptional = [
    { componentId: 'account-access', version: '1.0.0', enabled: true, dependencies: [] },
    { componentId: 'project-management', version: '1.0.0', enabled: true, dependencies: [] },
  ]
  const reinstallPlan = await createClientInstallPlan({
    ...input([account, projectManagement, projectTesting, projectArchitecture]),
    installed: installedWithoutOptional,
    disabledComponentIds: decoupled.disabledComponents,
  })
  checkpoint.equal(reinstallPlan.artifacts.some(item => item.componentId === 'project-testing'), false)
  checkpoint.equal(reinstallPlan.artifacts.some(item => item.componentId === 'project-architecture'), false)
})

caseTest('reinstall replenishes missing required capabilities and retires chrys-runtime while preserving optional plugin choices', {
  category: 'unit',
  reason: 'Reproduces the t1 legacy client inventory missing workflow-designer while still running retired chrys-runtime and having a user-disabled optional plugin.',
}, async () => {
  const bootstrap = structuredClone(clientBootstrapContract)
  const account = release('account-access', '1.0.0', { clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: ['account'] } })
  const groups = release('team-groups', '1.0.0', { clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: ['groups'] } })
  const auth = release('auth-management', '1.0.0', { clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: ['auth'] } })
  const agents = release('agent-management', '1.0.0', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: ['agents'] },
    dependencies: [{ componentId: 'agent-resources', range: '>=1.0.0-0 <2.0.0-0' }],
  })
  const resources = release('agent-resources', '1.0.0', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] },
  })
  const icodeAdapter = release('agent-adapter-icode', '1.0.0', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: ['chrys'] },
    dependencies: [
      { componentId: 'account-access', range: '>=1.0.0-0 <2.0.0-0' },
      { componentId: 'chrys-release-catalog-server', range: '>=3.0.0-0 <4.0.0-0', host: 'service' },
    ],
  })
  const workflow = release('workflow-designer', '1.0.36', {
    clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: ['workflow'] },
    dependencies: [{ componentId: 'agent-adapter-icode', range: '>=1.0.0-0 <2.0.0-0' }],
  })
  const scheduled = release('scheduled-tasks', '1.0.0', { clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] } })
  const mcpMarket = release('mcp-market', '1.0.0', { clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] } })
  const skillMarket = release('skill-market', '1.0.0', { clientInstall: { ...policy, platforms: [...policy.platforms], capabilities: [] } })
  const plugins = [account, groups, auth, agents, resources, icodeAdapter, workflow, scheduled, mcpMarket, skillMarket]
  const retirements = [{
    componentId: 'chrys-runtime',
    host: 'core' as const,
    action: 'disable' as const,
    reason: 'Replaced by agent-adapter-icode; preserve legacy data for migration.',
  }]
  const legacyInstalled = [
    { componentId: 'account-access', version: '1.0.0', enabled: true, dependencies: [] },
    { componentId: 'team-groups', version: '1.0.0', enabled: true, dependencies: [] },
    { componentId: 'auth-management', version: '1.0.0', enabled: true, dependencies: [] },
    { componentId: 'agent-management', version: '1.0.0', enabled: true, dependencies: [] },
    {
      componentId: 'chrys-runtime',
      version: '1.0.0',
      enabled: true,
      dependencies: [{ componentId: 'chrys-release-catalog-server', range: '>=1.0.0-0 <2.0.0-0', host: 'service' as const }],
      hostApi: '5',
      uiApi: '2',
    },
    { componentId: 'mcp-market', version: '1.0.0', enabled: true, dependencies: [] },
    { componentId: 'scheduled-tasks', version: '1.0.0', enabled: false, dependencies: [] },
  ]

  const freshPlan = await createClientInstallPlan({ ...input(plugins), bootstrap })
  checkpoint.equal(freshPlan.retirements, undefined)
  checkpoint.ok(freshPlan.artifacts.some(item => item.componentId === 'workflow-designer'))
  checkpoint.ok(freshPlan.artifacts.some(item => item.componentId === 'agent-adapter-icode'))
  checkpoint.ok(freshPlan.artifacts.some(item => item.componentId === 'scheduled-tasks'))

  const reinstallPlan = await createClientInstallPlan({ ...input(plugins), bootstrap, installed: legacyInstalled, retirements })
  checkpoint.ok(reinstallPlan.artifacts.some(item => item.componentId === 'workflow-designer' && item.version === '1.0.36'))
  checkpoint.ok(reinstallPlan.artifacts.some(item => item.componentId === 'agent-adapter-icode'))
  checkpoint.ok(reinstallPlan.artifacts.some(item => item.componentId === 'agent-resources'))
  checkpoint.ok(reinstallPlan.artifacts.some(item => item.componentId === 'mcp-market'))
  checkpoint.equal(reinstallPlan.artifacts.some(item => item.componentId === 'chrys-runtime'), false)
  checkpoint.equal(reinstallPlan.artifacts.some(item => item.componentId === 'scheduled-tasks'), false)
  checkpoint.equal(reinstallPlan.artifacts.some(item => item.componentId === 'skill-market'), false)
  checkpoint.deepEqual(reinstallPlan.retirements, retirements)

  await checkpoint.rejects(createClientInstallPlan({
    ...input(plugins),
    bootstrap,
    installed: [
      ...legacyInstalled,
      { componentId: 'local-chrys-consumer', version: '1.0.0', enabled: true, dependencies: [{ componentId: 'chrys-runtime', range: '>=1.0.0-0 <2.0.0-0' }] },
    ],
    retirements,
  }), /dependency is disabled: chrys-runtime/)
})

caseTest('catalog release validation surfaces invalid client install policy as HttpError 422 instead of HTTP 500', {
  category: 'unit',
  reason: 'Regression for control-host catalog schema compatibility: invalid clientInstall policy must fail with explicit HTTP 422 so Control base incompatibility detection does not see an opaque 500.',
}, async () => {
  const { createControlCatalog } = await import('../../../../applications/deployment/src/catalog.js')
  const { HttpError } = await import('../../../../../framework/shared/http/request-contract.js')
  const catalog = createControlCatalog({
    options: {},
    releaseDir: '/nonexistent-release-dir',
    deploymentEnvironment: 'test',
    artifacts: {
      npmExport: async () => Buffer.alloc(0),
      archiveArtifact: async () => undefined,
      readArtifact: async () => Buffer.alloc(0),
      hasArtifact: async () => false,
    } as any,
    remoteCatalog: async () => ({
      schemaVersion: 2 as const,
      revision: 'rev-1',
      releases: {
        login: {
          '1.0.0': {
            ...release('login', '1.0.0'),
            clientInstall: { default: true, platforms: [], capabilities: [] },
          },
        },
      },
      platform: {},
      bootstrap: {},
      features: {},
      combinations: {},
    }),
    businessIdentity: async () => ({ componentId: 'business-host', version: '1.0.0', sha256: 'a'.repeat(64) }),
  })
  await checkpoint.rejects(
    catalog.loadRelease('login', '1.0.0'),
    (error: unknown) => error instanceof HttpError && error.status === 422 && /invalid client install policy/.test(error.message),
  )
})

caseTest('dynamic plugin catalog derives companion dependencies from latest non-retired releases only', {
  category: 'unit',
  reason: 'Regression for multi-version catalogs where older releases depended on retired or dropped plugins while the latest release removed them.',
}, () => {
  const retiredProvider = release('agent-adapter-gemini', '2.0.5-test.49246999183', {
    clientInstall: { default: true, platforms: ['linux-x64'], capabilities: [] },
  })
  const droppedHelper = release('legacy-helper', '1.0.0', {
    clientInstall: { default: false, platforms: ['linux-x64'], capabilities: [] },
  })
  const activeCompanion = release('active-companion', '1.0.0', {
    clientInstall: { default: false, platforms: ['linux-x64'], capabilities: [] },
  })
  const oldConsumer = release('agent-management', '2.0.27-test.49246999183', {
    dependencies: [
      { componentId: 'agent-adapter-gemini', range: '>=2.0.0-0 <3.0.0-0' },
      { componentId: 'legacy-helper', range: '>=1.0.0-0 <2.0.0-0' },
    ],
  })
  const latestConsumer = release('agent-management', '2.0.35', {
    dependencies: [
      { componentId: 'active-companion', range: '>=1.0.0-0 <2.0.0-0' },
    ],
  })
  const resolved = resolveEnvironmentPlugins(
    { disabled: ['legacy-helper'], config: {} },
    [retiredProvider, droppedHelper, activeCompanion, oldConsumer, latestConsumer],
  )
  checkpoint.deepEqual(resolved.defaultClientComponents.sort(), ['active-companion', 'agent-management'])
  checkpoint.throws(
    () => resolveEnvironmentPlugins({ disabled: ['active-companion'], config: {} }, [retiredProvider, droppedHelper, activeCompanion, oldConsumer, latestConsumer]),
    /cannot be disabled/,
  )
})
