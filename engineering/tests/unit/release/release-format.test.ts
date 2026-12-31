// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { applicationPublicationVersion, applicationPublicationRoles } from '../../../release/publish-products.js'
import { checkedNpmArtifactRef } from '../../../release/src/npm-artifacts.js'
import type { NpmArtifactRef } from '../../../release/contracts/artifacts.js'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { sourceComponentSelection } from '../../../release/component-source-selection.js'
import { prepareComponentReleasePlan } from '../../../release/component-release-plan.js'
import { assertReusedHostsMatchSharedContracts } from '../../../release/shared-contract-guard.js'
import { npmReleaseExportFile } from '../../../release/src/npm-artifact-export.js'
import type { ReleaseCatalogSnapshot } from '../../../release/contracts/catalog.js'
import { checkedFrozenRelease } from '../../../release/src/release-format.js'
import { releaseMetadataSha256, releaseSnapshotBytes } from '../../../release/src/release-combination.js'
import { sha256 } from '../../../release/src/releases.js'
import type { ReleaseManifest } from '../../../release/contracts/releases.js'
import { checkReleaseClientUpdateProtocol } from '../../../release/contracts/releases.js'
import { releaseComponentIds, derivedReleaseComponentIds, excludedReleaseComponentIds } from '../../../release/src/release-request.js'
import inventory from '../../../release/release-components.json' with { type: 'json' }
import versions from '../../../release/versions.json' with { type: 'json' }
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { goArchive } from '../../../release/build/go-download.js'
import { existsSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createProductRelease, sameProductContent } from '../../../release/src/product-release.js'
import { productVersionState, assertProductReleases } from '../../../release/contracts/product-release.js'
import { clientPlatformIds } from '../../../release/contracts/client-platform.js'
import { goToolchainCachePath } from '../../../release/build/client-process-runners.js'

caseTest('product versions verify exact installed combinations while optional plugins and third-party extensions remain independent', {
  category: 'unit', reason: 'Exercises product membership against required platforms, optional official plugins, disabled members and real artifact identity differences.',
}, () => {
  const release = (componentId: string, hostApi = 'component-v1'): ReleaseManifest => ({ componentId, hostApi, version: '1.0.0',
    sha256: 'a'.repeat(64), publisher: 'icode-teams-official', artifact: 'artifact.json', dependencies: [],
    source: { ref: 'main', commit: 'a'.repeat(40) }, builtAt: '2026-11-16T00:00:00Z',
    npmArtifact: { registry: 'https://registry.example.invalid/', name: `@icode-teams/component-${componentId}`, version: '1.0.0', integrity: 'sha512-test', tarball: `https://registry.example.invalid/${componentId}.tgz`, releaseFormat: 2 } })
  const releases = [...clientPlatformIds.map(id => release(id)), release('hook-management', '5')]
  const product = createProductRelease('client', '2.0.0', releases, '2026-11-16T00:00:00Z')
  const installation = { release: product, deploymentId: 'd'.repeat(64) }
  checkpoint.deepEqual(assertProductReleases({ client: product }, releases.filter(item => item.componentId !== 'hook-management')), { client: product })
  checkpoint.throws(() => assertProductReleases({ client: product }, releases.filter(item => item.componentId !== 'client-core')), /differs/)
  checkpoint.throws(() => assertProductReleases({ client: product }, releases.map(item => item.componentId === 'client-ui' ? { ...item, sha256: 'b'.repeat(64) } : item)), /outside/)
  const signedExtension: ReleaseManifest = {
    componentId: 'ext-notebook',
    hostApi: '5',
    version: '1.0.1',
    type: 'feature',
    sourceKind: 'teams',
    sha256: 'd'.repeat(64),
    size: 512,
    publisher: '@teams-private-extensions/plugins',
    artifact: 'artifact.json',
    dependencies: [],
    businessScope: { id: 'ext-notebook', owner: 'example/teams-addons', role: 'client' },
    source: { ref: 'example/teams-addons', commit: 'a'.repeat(40) },
    builtAt: '2026-11-16T00:00:00Z',
  }
  checkpoint.throws(() => assertProductReleases({ client: product }, [...releases, signedExtension]), /outside/)
  checkpoint.deepEqual(assertProductReleases({ client: product }, [...releases, signedExtension], { allowExternalFeeds: true }), { client: product })
  checkpoint.throws(() => assertProductReleases({ client: product }, [...releases, signedExtension, release('unexpected-main-client', '5')], { allowExternalFeeds: true }), /outside/)
  const material = { ...product.members[0]!, componentId: 'bootstrap', hostApi: 'package-v1' }
  const first = createProductRelease('client', '2.0.0', releases, product.createdAt, { combination: { ...product, members: [material], product: undefined }, assemblyInputSha256: 'c'.repeat(64), source: product.source })
  const serverReleases = [release('control-host', 'server-host-v1'), release('business-host', 'server-host-v1')]
  const serverMaterial = { ...material, componentId: 'server-install' }
  const serverProduct = (publicationBatch: string) => createProductRelease('server', '2.0.0', serverReleases, product.createdAt, {
    combination: { ...product, members: [{ ...serverMaterial, publicationBatch }], product: undefined }, assemblyInputSha256: 'c'.repeat(64), source: product.source,
  })
  checkpoint.equal(serverProduct('a'.repeat(64)).id, serverProduct('b'.repeat(64)).id, 'archive transaction references do not change the binary identity')
  checkpoint.equal(sameProductContent(serverProduct('a'.repeat(64)), serverProduct('b'.repeat(64))), true)
  const serverChanged = serverProduct('b'.repeat(64))
  checkpoint.equal(sameProductContent(serverChanged, { ...serverChanged, product: { ...serverChanged.product, materials: [{ ...serverMaterial, sha256: 'f'.repeat(64) }] } }), false, 'changed server material bytes require a new application version')
  const repackaged = createProductRelease('client', '2.0.0', releases, '2026-11-17T00:00:00Z', { combination: { ...product, members: [{ ...material, version: '9.0.0', sha256: 'd'.repeat(64) }], product: undefined }, assemblyInputSha256: 'c'.repeat(64), source: { ...product.source, buildNumber: '42' } })
  checkpoint.equal(sameProductContent(first, repackaged), true, 'another end packaging run retains the unchanged application identity')
  checkpoint.equal(sameProductContent(first, { ...repackaged, product: { ...repackaged.product, assemblyInputSha256: 'd'.repeat(64) } }), false, 'changed bootstrap inputs require a new application version')
  checkpoint.equal(sameProductContent(first, { ...repackaged, members: repackaged.members.map(member => member.componentId === 'client-ui' ? { ...member, sha256: 'e'.repeat(64) } : member) }), false, 'changed application bytes cannot overwrite the same version')

  const actual = releases.map(item => ({ id: item.componentId, version: item.version, installation: { version: item.version, enabled: true, artifactSha256: item.sha256 } }))
  checkpoint.equal(productVersionState(installation, actual).status, 'verified')
  checkpoint.equal(productVersionState(installation, actual.filter(item => item.id !== 'hook-management')).status, 'modified')
  checkpoint.deepEqual(productVersionState(installation, actual.filter(item => item.id !== 'hook-management')).differences, ['hook-management'])
  checkpoint.equal(productVersionState(installation, actual.filter(item => item.id !== 'hook-management'), { disabledComponentIds: ['hook-management'] }).status, 'verified')
  checkpoint.equal(productVersionState(installation, actual.map(item => item.id === 'hook-management' ? { ...item, installation: { ...item.installation, enabled: false } } : item)).status, 'modified')
  checkpoint.equal(productVersionState(installation, actual.map(item => item.id === 'hook-management' ? { ...item, installation: { ...item.installation, enabled: false } } : item), { disabledComponentIds: ['hook-management'] }).status, 'verified')
  checkpoint.equal(productVersionState(installation, [...actual, { ...actual[0]!, id: 'third-party-extension' }]).status, 'verified')
  checkpoint.deepEqual(productVersionState(installation, actual.filter(item => item.id !== 'client-ui')).differences, ['client-ui'])
  checkpoint.deepEqual(productVersionState(installation, actual.map(item => item.id === 'client-ui' ? { ...item, installation: { ...item.installation, artifactSha256: 'b'.repeat(64) } } : item)).differences, ['client-ui'])
  checkpoint.deepEqual(productVersionState(installation, [...actual, { ...actual[0]!, id: 'agent-management' }]).differences, ['agent-management'])
  checkpoint.equal(productVersionState(undefined, actual).status, 'unconfirmed')
  checkpoint.throws(() => createProductRelease('client', '2.0.0', releases.filter(item => item.componentId !== 'client-core'), product.createdAt), /incomplete/)
  checkpoint.throws(() => createProductRelease('client', '2.0.0', releases.map(item => ({ ...item, version: '1.0.0-test.1' })), product.createdAt), /stable product/)
})

caseTest('application publication uses declared MAIN versions and original TEST run versions', {
  category: 'unit', reason: 'Exercises the publication version boundary; TEST retry identity is independent of executor attempt and formal publication never invents a version.',
}, () => {
  checkpoint.equal(applicationPublicationVersion('0.0.2', 'test', '42'), '0.0.2-test.42')
  checkpoint.equal(applicationPublicationVersion('0.0.2', 'prod', '42'), '0.0.2')
  checkpoint.equal(applicationPublicationVersion('0.0.2', 'prod', '43'), '0.0.2')
  checkpoint.throws(() => applicationPublicationVersion('0.0.2', 'test'), /original publication run/)
  checkpoint.throws(() => applicationPublicationVersion('0.0.2-test.42', 'prod'), /stable source declaration/)
  const client = [...clientPlatformIds, 'platform', 'bootstrap'].map(componentId => ({ componentId }))
  checkpoint.deepEqual(applicationPublicationRoles('client-full', client), ['client'])
  checkpoint.deepEqual(applicationPublicationRoles('catalog', []), [])
  checkpoint.throws(() => applicationPublicationRoles('all', client), /complete server publication/)
  checkpoint.throws(() => applicationPublicationRoles('client-full', client.filter(item => item.componentId !== 'bootstrap')), /installation materials/)
  checkpoint.throws(() => applicationPublicationRoles('server-full', [{ componentId: 'business-host' }]), /installation materials/)
})

caseTest('release inventory owns every build entry and explicitly excludes historical branch members', { category: 'unit', reason: 'Checks the publication inventory contract and real source entries, without constructing a second inferred catalog.' }, () => {
  checkpoint.deepEqual([...releaseComponentIds].sort(), Object.keys(versions.components).sort())
  checkpoint.equal(new Set([...releaseComponentIds, ...derivedReleaseComponentIds]).size, releaseComponentIds.length + derivedReleaseComponentIds.length)
  for (const entry of Object.values(inventory.components)) {
    checkpoint.ok(entry.buildInputs.length)
    for (const path of entry.buildInputs) checkpoint.ok(existsSync(path), path)
  }
  checkpoint.deepEqual(excludedReleaseComponentIds, ['sample-tool-management', 'sample-tool-management-server', 'network-admission', 'network-admission-server', 'pi-tool', 'pi-tool-server', 'skill-team-collaboration-release-tracking', 'skill-requirement-discussion', 'skill-collaboration-workflow-orchestrate'])
  for (const id of excludedReleaseComponentIds) checkpoint.equal(releaseComponentIds.includes(id), false)
  for (const name of ['teams-collaboration', 'teams-configuration'] as const) {
    const inputs = inventory.components[`skill-${name}`].buildInputs
    const visit = (directory: string): void => { for (const entry of readdirSync(directory, { withFileTypes: true })) { const path = `${directory}/${entry.name}`; if (entry.isDirectory()) visit(path); else checkpoint.ok(inputs.includes(path), `Skill file missing from fingerprint: ${path}`) } }
    visit(`.agents/skills/${name}`)
  }
  const installerInputs = inventory.components['client-installer'].buildInputs
  for (const nativeInput of [
    'engineering/release/build/client-process-runners.ts',
    'framework/client/installation/src/native/linux-process-runner.go',
    'framework/client/installation/src/native/windows-control-pipe.go',
    'framework/client/installation/src/native/darwin-process-runner.go',
  ]) {
    checkpoint.ok(installerInputs.includes(nativeInput), `Installer native build input missing from fingerprint: ${nativeInput}`)
  }
})

caseTest('Control UI source ownership selects control-host from the real inventory and stage-one plan', { category: 'unit', reason: 'Checks explicit prefix ownership for the UI modules imported by Control, excludes documentation and lookalike paths, and freezes the plan without packaging.' }, async () => {
  const roots: string[] = ['console/src/',
    'observability/telemetry/src/adapters/browser/', 'observability/telemetry/src/telemetry-record.ts', 'observability/telemetry/contracts/evidence.ts',
    'framework/client/ui/src/contracts/browser-observation.ts']
  const sources: string[] = ['console/src/ui/pages/business/page.tsx',
    'observability/telemetry/src/adapters/browser/telemetry.ts', 'observability/telemetry/src/telemetry-record.ts', 'observability/telemetry/contracts/evidence.ts',
    'framework/client/ui/src/contracts/browser-observation.ts',
    'console/src/ui/pages/versions/page.tsx', 'console/src/ui/pages/dependencies/page.tsx']
  const basis = { mainCommit: 'c'.repeat(40), baseCommit: 'b'.repeat(40) }
  const prepare = async (paths: string[]) => {
    const selection = sourceComponentSelection(paths, inventory.components), reads: string[][] = []
    const plan = await prepareComponentReleasePlan({
      request: { ref: 'feature/control-ui', channel: 'test', scope: 'components', components: [] },
      sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), registry: 'https://registry.example/', buildNumber: '7',
      testSelection: { ...basis, ...selection },
      readInputs: async (_commit: string, selected: string[]) => {
        reads.push([...selected])
        return Object.fromEntries(selected.map(id => [id, { sha256: 'b'.repeat(64), files: paths }]))
      },
      versions: { 'control-host': '1.0.1' },
    })
    return { selection, reads, plan }
  }
  checkpoint.deepEqual([...inventory.components['control-host'].sourceRoots].sort(), [...roots].sort())
  for (const path of sources) {
    checkpoint.ok(existsSync(path), path)
    const { selection, reads, plan } = await prepare([path])
    checkpoint.deepEqual(selection, { components: ['control-host'], unownedSources: [], ambiguousSources: [] })
    checkpoint.deepEqual(reads, [['control-host']])
    checkpoint.deepEqual(plan.new.map(item => [item.componentId, item.version, item.reason]), [['control-host', '1.0.1-test.7', ['branch source ownership']]])
    checkpoint.deepEqual(plan.testBasis, basis)
  }
  checkpoint.deepEqual((await prepare(sources)).selection, { components: ['control-host'], unownedSources: [], ambiguousSources: [] })
  const ignored = ['docs/product/assets/teams-product-architecture-source.md', 'docs/product/assets/control-theme.css', 'docs/product/assets/control-ui.ts']
  const documentation = await prepare(ignored)
  checkpoint.deepEqual(documentation.selection, { components: [], unownedSources: [], ambiguousSources: [] })
  checkpoint.deepEqual(documentation.plan.new, [])
  checkpoint.deepEqual(documentation.reads, [])
  const lookalikes = ['engineering/release/ui/main/publication-page.ts', 'observability/diagnostics/ui/client/diagnostic-pages.ts',
    'operations/applications/deployment/ui/client/deployment-pages.ts', 'operations/applications/ui-other/dependency-graph.ts']
  checkpoint.deepEqual(sourceComponentSelection(lookalikes, inventory.components), { components: [], unownedSources: lookalikes, ambiguousSources: [] })
})

caseTest('reuse qualification names the incompatible component and validates frozen description size and digest', { category: 'unit', reason: 'Checks early catalog qualification before any artifact or historical source download.' }, () => {
  const release: ReleaseManifest = { componentId: 'data-access', version: '0.0.1-test.60', hostApi: '4', publisher: 'icode-teams-official', artifact: 'artifact.json', size: 2, sha256: sha256(Buffer.from('{}')) }
  checkpoint.throws(() => checkedFrozenRelease(release), /data-access@0\.0\.1-test\.60.*not frozen release format 2/)
  const bytes = releaseSnapshotBytes(release)
  release.npmArtifact = { registry: 'https://registry.example/npm-v2/', name: '@icode-teams/component-data-access', version: release.version,
    integrity: `sha512-${Buffer.alloc(64).toString('base64')}`, tarball: 'https://registry.example/npm-v2/data.tgz', releaseFormat: 2,
    description: { sha256: sha256(bytes), size: bytes.length } }
  checkpoint.doesNotThrow(() => checkedFrozenRelease(release))
  release.npmArtifact.description!.size++
  checkpoint.throws(() => checkedFrozenRelease(release), /data-access@0\.0\.1-test\.60.*digest and size/)
  release.npmArtifact.description!.size--
  release.publisher = 'changed-publisher'
  checkpoint.throws(() => checkedFrozenRelease(release), /digest and size/)
})

caseTest('frozen npm references reject malformed format and description proofs before transport', { category: 'unit', reason: 'Exercises the shared reference boundary used by Control, Core and Business before any registry access.' }, () => {
  const reference: NpmArtifactRef = { registry: 'https://registry.example/npm-v2/', name: '@icode-teams/component-data-access', version: '0.0.1-test.1',
    integrity: `sha512-${Buffer.alloc(64).toString('base64')}`, tarball: 'https://registry.example/npm-v2/data.tgz', releaseFormat: 2,
    description: { sha256: 'a'.repeat(64), size: 128 } }
  checkpoint.doesNotThrow(() => checkedNpmArtifactRef(reference))
  for (const change of [{ releaseFormat: 3 }, { description: undefined }, { description: { sha256: 'a'.repeat(63), size: 128 } },
    { description: { sha256: 'a'.repeat(64), size: 0 } }, { description: { sha256: 'a'.repeat(64), size: 1.5 } },
    { description: { sha256: 'a'.repeat(64), size: Number.MAX_SAFE_INTEGER + 1 } }, { releaseFormat: undefined }]) {
    checkpoint.throws(() => checkedNpmArtifactRef({ ...reference, ...change } as NpmArtifactRef), /@icode-teams\/component-data-access@0\.0\.1-test\.1/)
  }
  checkpoint.throws(() => checkedNpmArtifactRef({ ...reference, name: '@icode-teams/installation-server-install' }), /invalid frozen release.json proof/)
})

caseTest('restart participant capabilities are explicit frozen metadata without upgrading historical declarations', { category: 'unit', reason: 'Checks optional release metadata admission and the frozen description/hash boundary without inferring support for older artifacts.' }, () => {
  for (const componentId of ['client-core', 'client-daemon', 'client-web-gateway']) {
    const historical: ReleaseManifest = { componentId, version: '1.0.0', hostApi: 'component-v1', publisher: 'icode-teams-official', artifact: 'artifact.json', sha256: 'a'.repeat(64) }
    const originalDescription = releaseSnapshotBytes(historical), originalMetadata = releaseMetadataSha256(historical)
    checkpoint.doesNotThrow(() => checkReleaseClientUpdateProtocol(historical))
    checkpoint.equal(Object.hasOwn(historical, 'clientUpdateProtocol'), false)
    checkpoint.deepEqual(releaseSnapshotBytes(historical), originalDescription)
    checkpoint.equal(releaseMetadataSha256(historical), originalMetadata)
    const current: ReleaseManifest = { ...historical, clientUpdateProtocol: 1 }
    checkpoint.doesNotThrow(() => checkReleaseClientUpdateProtocol(current))
    checkpoint.equal(JSON.parse(releaseSnapshotBytes(current).toString()).clientUpdateProtocol, 1)
    checkpoint.notEqual(releaseMetadataSha256(current), originalMetadata)
    for (const clientUpdateProtocol of [null, 0, 2, '1', true]) checkpoint.throws(() => checkReleaseClientUpdateProtocol({ ...current, clientUpdateProtocol }), /invalid client update protocol declaration/)
    checkpoint.throws(() => checkReleaseClientUpdateProtocol({ ...current, hostApi: '5' }), /invalid client update protocol declaration/)
  }
  for (const componentId of ['client-ui', 'client-cli', 'client-installer', 'account-access']) {
    checkpoint.doesNotThrow(() => checkReleaseClientUpdateProtocol({ componentId, hostApi: 'component-v1' }))
    checkpoint.throws(() => checkReleaseClientUpdateProtocol({ componentId, hostApi: 'component-v1', clientUpdateProtocol: 1 }), /invalid client update protocol declaration/)
  }
})

caseTest('Go toolchain offline reuse verifies pinned bytes before exposing the build input', {
  category: 'unit', reason: 'Checks digest-keyed cache reuse and explicit corruption failure without contacting an external host.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'go-download-'))
  const bytes = Buffer.from('toolchain')
  const digest = createHash('sha256').update(bytes).digest('hex')
  const cached = join(root, digest)
  try {
    await writeFile(cached, bytes)
    const file = await goArchive('go.tar.gz', digest, root, root)
    checkpoint.deepEqual(await readFile(file), bytes)
    await rm(file)
    await writeFile(cached, 'damaged')
    await checkpoint.rejects(goArchive('go.tar.gz', digest, root, root), /checksum mismatch/)
    checkpoint.deepEqual(await readdir(root), [digest])
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('Go process runner toolchain cache resolves outside node_modules across CI and host environments', {
  category: 'unit', reason: 'Guards against writing Go toolchain downloads into sealed read-only node_modules during packaging.',
}, () => {
  const outsideNodeModules = (resolved: string) => checkpoint.equal(/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(resolved), false, resolved)
  const cases: Array<[string, string]> = [
    [goToolchainCachePath({ ICODE_GO_TOOLCHAIN_CACHE: '/var/cache/custom-go', RUNNER_TOOL_CACHE: '/opt/tool-cache', XDG_CACHE_HOME: '/tmp/xdg' }, 'linux'), '/var/cache/custom-go'],
    [goToolchainCachePath({ ICODE_GO_TOOLCHAIN_CACHE: 'C:\\cache\\custom-go', RUNNER_TOOL_CACHE: 'C:\\actions-runner\\_work\\_tool' }, 'win32'), 'C:\\cache\\custom-go'],
    [goToolchainCachePath({ ICODE_GO_TOOLCHAIN_CACHE: '   ', RUNNER_TOOL_CACHE: 'C:\\actions-runner\\hw-win-4-1\\_work\\_tool', XDG_CACHE_HOME: 'C:\\actions-runner-cache\\hw-win-4-1\\xdg' }, 'win32'), 'C:\\actions-runner\\hw-win-4-1\\_work\\_tool\\icode-teams-go'],
    [goToolchainCachePath({ RUNNER_TOOL_CACHE: '/opt/actions-runner/hw-linux-1-1/_work/_tool', XDG_CACHE_HOME: '/var/cache/icode-runner/xdg' }, 'linux'), '/opt/actions-runner/hw-linux-1-1/_work/_tool/icode-teams-go'],
    [goToolchainCachePath({ XDG_CACHE_HOME: 'C:\\actions-runner-cache\\hw-win-4-1\\xdg', LOCALAPPDATA: 'C:\\Users\\ci\\AppData\\Local' }, 'win32'), 'C:\\actions-runner-cache\\hw-win-4-1\\xdg\\icode-teams\\teams-go'],
    [goToolchainCachePath({ XDG_CACHE_HOME: '/var/cache/icode-runner/hw-linux-1-1/xdg', HOME: '/var/lib/icode-runner-1' }, 'linux'), '/var/cache/icode-runner/hw-linux-1-1/xdg/icode-teams/teams-go'],
    [goToolchainCachePath({ LocalAppData: 'C:\\Users\\dev\\AppData\\Local', USERPROFILE: 'C:\\Users\\dev' }, 'win32'), 'C:\\Users\\dev\\AppData\\Local\\icode-teams\\teams-go'],
    [goToolchainCachePath({ USERPROFILE: 'C:\\Users\\dev' }, 'win32'), 'C:\\Users\\dev\\AppData\\Local\\icode-teams\\teams-go'],
    [goToolchainCachePath({ HOME: '/Users/dev' }, 'darwin'), '/Users/dev/Library/Caches/icode-teams/teams-go'],
    [goToolchainCachePath({ HOME: '/home/dev' }, 'linux'), '/home/dev/.cache/icode-teams/teams-go'],
  ]
  for (const [actual, expected] of cases) {
    checkpoint.equal(actual, expected)
    outsideNodeModules(actual)
  }
  outsideNodeModules(goToolchainCachePath())
  checkpoint.throws(() => goToolchainCachePath({}, 'linux', ''), /ICODE_GO_TOOLCHAIN_CACHE/)
  checkpoint.throws(() => goToolchainCachePath({}, 'win32', '   '), /ICODE_GO_TOOLCHAIN_CACHE/)
})

caseTest('incremental release guards block shared contract changes when affected runtime hosts are omitted or reused stale', {
  category: 'unit',
  reason: 'Exercises Stage-1 unowned shared-contract detection and Stage-2 reused-host drift blocking without invoking git or registry transport.',
}, async () => {
  const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  const staleCommit = 'b'.repeat(40)
  const contractFile = 'framework/shared/plugin-validation/declarations.ts'
  const basis = { mainCommit: staleCommit, baseCommit: staleCommit }
  const readInputs = async (_commit: string, ids: string[]) => Object.fromEntries(ids.map(id => [
    id,
    { sha256: 'c'.repeat(64), files: ['control-host', 'client-core'].includes(id) ? [contractFile] : [] },
  ]))

  await checkpoint.rejects(
    prepareComponentReleasePlan({
      request: { ref: 'codex/contract-change', channel: 'test', scope: 'components', components: [] },
      sourceCommit,
      registry: 'https://registry.example/',
      buildNumber: '7',
      testSelection: { ...basis, components: ['agent-adapter-icode'], unownedSources: [contractFile], ambiguousSources: [] },
      readInputs,
      versions: { 'agent-adapter-icode': '2.0.8', 'control-host': '2.1.92', 'client-core': '1.0.73' },
    }),
    /release action required: shared contract changes \(framework\/shared\/plugin-validation\/declarations\.ts\) affect runtime host\(s\) not included in this batch \(control-host, client-core\); include them via --scope agent-adapter-icode,client-core,control-host/,
  )

  const included = await prepareComponentReleasePlan({
    request: { ref: 'codex/contract-change', channel: 'test', scope: 'agent-adapter-icode,control-host,client-core', components: ['agent-adapter-icode', 'control-host', 'client-core'] },
    sourceCommit,
    registry: 'https://registry.example/',
    buildNumber: '7',
    testSelection: { ...basis, components: ['agent-adapter-icode'], unownedSources: [contractFile], ambiguousSources: [] },
    readInputs,
    versions: { 'agent-adapter-icode': '2.0.8', 'control-host': '2.1.92', 'client-core': '1.0.73' },
  })
  checkpoint.deepEqual(included.new.map(item => item.componentId), ['agent-adapter-icode', 'control-host', 'client-core'])

  const testOnly = await prepareComponentReleasePlan({
    request: { ref: 'codex/test-only', channel: 'test', scope: 'components', components: [] },
    sourceCommit,
    registry: 'https://registry.example/',
    buildNumber: '7',
    testSelection: { ...basis, components: ['agent-adapter-icode'], unownedSources: ['framework/shared/plugin-validation/declarations.test.ts'], ambiguousSources: [] },
    readInputs,
    versions: { 'agent-adapter-icode': '2.0.8' },
  })
  checkpoint.deepEqual(testOnly.new.map(item => item.componentId), ['agent-adapter-icode'])

  const catalog: ReleaseCatalogSnapshot = {
    schemaVersion: 2,
    revision: 'd'.repeat(64),
    releases: {
      'control-host': { '2.1.92': { componentId: 'control-host', version: '2.1.92', hostApi: 'server-host-v1', sha256: 'e'.repeat(64), artifact: 'a.json', publisher: 'icode-teams-official', source: { ref: 'main', commit: staleCommit } } },
      'client-core': { '1.0.74-test.7': { componentId: 'client-core', version: '1.0.74-test.7', hostApi: 'component-v1', sha256: 'f'.repeat(64), artifact: 'b.json', publisher: 'icode-teams-official', source: { ref: 'codex/branch', commit: sourceCommit } } },
    },
    platform: {},
    bootstrap: {},
    features: {},
    combinations: {},
  }
  await checkpoint.rejects(
    assertReusedHostsMatchSharedContracts({
      sourceCommit,
      rebuiltIds: new Set(['agent-adapter-icode', 'client-core']),
      versions: { 'control-host': '2.1.92', 'client-core': '1.0.74-test.7' },
      catalog,
      diffPaths: () => [contractFile],
      readInputs,
    }),
    /release action required: reused host\(s\) predate shared contract changes.*control-host@2\.1\.92/,
  )

  await checkpoint.doesNotReject(assertReusedHostsMatchSharedContracts({
    sourceCommit,
    rebuiltIds: new Set(['agent-adapter-icode', 'control-host', 'client-core']),
    versions: { 'control-host': '2.1.92', 'client-core': '1.0.74-test.7' },
    catalog,
    diffPaths: () => [contractFile],
    readInputs,
  }))
  await checkpoint.doesNotReject(assertReusedHostsMatchSharedContracts({
    sourceCommit,
    rebuiltIds: new Set(['agent-adapter-icode']),
    versions: { 'control-host': '2.1.92', 'client-core': '1.0.74-test.7' },
    catalog,
    diffPaths: () => ['business/domain/agent-adapter-icode/manifest.json'],
    readInputs,
  }))
})

caseTest('npmReleaseExportFile rejects in-memory release snapshots that drift from their frozen npm description proof', {
  category: 'unit',
  reason: 'Verifies early detection of local metadata mutation before hitting the registry.',
}, () => {
  const release: ReleaseManifest = {
    componentId: 'agent-adapter-icode',
    version: '2.0.8',
    hostApi: '6',
    sourceKind: 'teams',
    publisher: 'icode-teams-official',
    artifact: 'artifact.json',
    size: 4,
    sha256: sha256(Buffer.from('body')),
    dependencies: [{ componentId: 'agent-management', range: '>=1.0.0 <2.0.0-0', activation: 'on-demand' }],
  }
  const bytes = releaseSnapshotBytes(release)
  release.npmArtifact = {
    registry: 'https://registry.example/npm-v2/',
    name: '@icode-teams/component-agent-adapter-icode',
    version: '2.0.8',
    integrity: `sha512-${Buffer.alloc(64).toString('base64')}`,
    tarball: 'https://registry.example/npm-v2/agent-adapter-icode.tgz',
    releaseFormat: 2,
    description: { sha256: sha256(bytes), size: bytes.length },
  }
  const proof = npmReleaseExportFile(release)
  checkpoint.equal(proof.descriptionSha256, sha256(bytes))
  checkpoint.equal(proof.descriptionSize, bytes.length)

  const stripped: ReleaseManifest = { ...release, dependencies: [{ componentId: 'agent-management', range: '>=1.0.0 <2.0.0-0' }] }
  checkpoint.throws(() => npmReleaseExportFile(stripped), /release snapshot differs from its frozen npm description: agent-adapter-icode@2\.0\.8/)
})
