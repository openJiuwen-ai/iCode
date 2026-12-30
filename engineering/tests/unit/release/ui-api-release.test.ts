// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint } from '../../../testing/flow-test.js'
import { describePlugin } from '../../../release/plugin-release.js'
import { checkPluginReleaseMetadata } from '../../../release/contracts/plugin-release-validation.js'
import { checkCatalogReleaseUiMetadata, checkPlatformUiApiMetadata, checkReleaseUiMetadata, checkUiHostCompatibility, uiApiHostComponentIds, uiApiCapabilityComponentIds, uiApiGatewayComponentIds, uiApiHostIdsFor } from '../../../release/contracts/ui-api.js'
import { CLIENT_HOST_CONTRACT_VERSION, WINDOWS_ENV_HELPER_BUNDLE_MARKER, WINDOWS_ENV_HELPER_PROTOCOL, checkClientHostContractCompatibility, checkPlatformClientHostContractMetadata, checkReleaseClientHostContracts, derivePluginHostContracts } from '../../../release/contracts/client-host-contracts.js'
import { checkedCatalog } from '../../../release/src/npm-release-catalog.js'
import { npmArtifactName } from '../../../release/src/npm-artifacts.js'
import { packPlugin } from '../../../release/build/plugin.js'
import { validateCoreArtifact } from '../../../../framework/client/updates/src/core-candidate.js'
import { clientPlatformFiles } from '../../../release/contracts/client-platform.js'
import { sha256 } from '../../../release/src/releases.js'

const manifest = { id: 'ui-consumer', version: '1.0.0', hostApi: '5', ui: 'ui.js', uiApi: '5', business: 'business.js', contract: 'contract.js',
  contributions: [{ id: 'consumer', slot: 'page', title: 'Consumer', groupId: 'shared' }] }
const publication = { artifact: 'artifact.json', publisher: 'icode-teams-official' }

caseTest('plugin publication preserves the required UI API and new declarations cannot be stripped or rewritten', { category: 'unit', reason: 'Checks immutable Manifest-to-Release projection and admission before installation.' }, () => {
  const release = describePlugin(Buffer.from(JSON.stringify({ manifest })), publication)
  checkpoint.equal(release.uiApi, '5')
  checkpoint.throws(() => checkPluginReleaseMetadata(manifest, { ...release, uiApi: undefined }), /release UI API differs/)
  checkpoint.throws(() => checkPluginReleaseMetadata(manifest, { ...release, uiApi: '4' }), /release UI API differs/)
  const old = { ...manifest, uiApi: '4' }
  checkpoint.equal(describePlugin(Buffer.from(JSON.stringify({ manifest: old })), publication).uiApi, '4')
  checkpoint.doesNotThrow(() => checkPluginReleaseMetadata(old, { ...release, uiApi: undefined }))
  checkpoint.throws(() => describePlugin(Buffer.from(JSON.stringify({ ...manifest, componentId: manifest.id, hostApi: 'server-v2' })), publication), /invalid release UI API/)
})

caseTest('UI capability selection uses exact platform releases and rejects each missing or unsupported provider', { category: 'unit', reason: 'Tests independent publication compatibility without manufacturing support for older artifacts.' }, () => {
  const plugin = describePlugin(Buffer.from(JSON.stringify({ manifest })), publication)
  const hosts = uiApiHostComponentIds.map(componentId => ({ componentId, version: '7.3.1', hostApi: 'component-v1', supportedUiApis: ['2', '3', '4', '5'] }))
  checkpoint.doesNotThrow(() => checkUiHostCompatibility([plugin, ...hosts]))
  for (const host of hosts) {
    checkpoint.throws(() => checkUiHostCompatibility([plugin, ...hosts.filter(item => item !== host)]), /does not declare support/)
    checkpoint.throws(() => checkUiHostCompatibility([plugin, ...hosts.map(item => item === host ? { ...item, supportedUiApis: ['4'] } : item)]), /does not declare support/)
    checkpoint.throws(() => checkUiHostCompatibility([plugin, ...hosts.map(item => item === host ? { ...item, supportedUiApis: undefined } : item)]), /does not declare support/)
  }
  checkpoint.throws(() => checkUiHostCompatibility([{ ...plugin, uiApi: '6' }, ...hosts]), /requires UI API 6/)
  checkpoint.doesNotThrow(() => checkUiHostCompatibility([{ ...plugin, uiApi: undefined }]))
  checkpoint.throws(() => checkUiHostCompatibility([{ ...plugin, uiApi: '8' }, ...hosts]), /requires UI API 8/)
  checkpoint.doesNotThrow(() => checkUiHostCompatibility([{ ...plugin, uiApi: '8' }, ...hosts.map(host => ({ ...host, supportedUiApis: ['2', '3', '4', '5', '8'] }))]))
})

caseTest('capability metadata rejects malformed, misplaced and artifact-mismatched support declarations', { category: 'unit', reason: 'Checks catalog/install schema rejection and actual platform artifact comparison.' }, () => {
  for (const value of [[], ['5', '5'], ['05'], [5], '5', ['latest']]) checkpoint.throws(() => checkReleaseUiMetadata({ componentId: 'client-ui', hostApi: 'component-v1', supportedUiApis: value }), /invalid supported UI APIs/)
  checkpoint.throws(() => checkReleaseUiMetadata({ componentId: 'plugin', hostApi: '5', supportedUiApis: ['5'] }), /invalid supported UI APIs/)
  checkpoint.throws(() => checkPlatformUiApiMetadata({}, { componentId: 'client-core', supportedUiApis: ['5'] }), /differ from platform artifact/)
  checkpoint.throws(() => checkPlatformUiApiMetadata({ supportedUiApis: ['5'] }, { componentId: 'client-core' }), /differ from platform artifact/)
  checkpoint.doesNotThrow(() => checkPlatformUiApiMetadata({ supportedUiApis: ['5'] }, { componentId: 'client-core', supportedUiApis: ['5'] }))
  const bytes = Buffer.from(JSON.stringify({ componentId: 'client-core', version: '2.0.0', supportedUiApis: ['4'], files: Object.fromEntries(clientPlatformFiles['client-core'].map(name => [name, Buffer.from('code').toString('base64')])) }))
  const desired = { id: 'client-core', version: '2.0.0', release: { ...publication, componentId: 'client-core', version: '2.0.0', hostApi: 'component-v1', sha256: sha256(bytes), supportedUiApis: ['5'] } }
  checkpoint.throws(() => validateCoreArtifact(desired, bytes), /differ from platform artifact/)
})

caseTest('plugin pack reuses UI contribution admission before assigning publication provenance', { category: 'unit', reason: 'Exercises the real pack entry against invalid declarations before an artifact can be released.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-ui-pack-'))
  try {
    const input = { module: join(root, 'pack.mjs'), exportName: 'pack' }
    for (const [changed, error] of [
      [{ ...manifest, uiApi: '4' }, /UI navigation groups require UI API 5/],
      [{ ...manifest, uiApi: '15' }, /invalid plugin UI API declaration/],
      [{ ...manifest, uiApi: '8' }, /UI API 8 requires uiExtensions/],
      [{ ...manifest, uiApi: '8', uiExtensions: { provides: [{ id: 'someone-else.state', version: 1 }], consumes: [] } }, /namespace/],
      [{ ...manifest, ui: undefined }, /invalid plugin UI API declaration/],
      [{ ...manifest, ui: '' }, /plugin artifact entry is missing/],
      [{ ...manifest, contributions: [{ ...manifest.contributions[0], groupId: 'unknown-group' }] }, /group/],
      [{ ...manifest, contributions: [...manifest.contributions, ...manifest.contributions] }, /duplicate plugin contribution/],
    ] as const) {
      await writeFile(input.module, `import { writeFile } from 'node:fs/promises'; export async function pack(version, file) { await writeFile(file, JSON.stringify(${JSON.stringify({ manifest: changed, files: { 'ui.js': '', 'business.js': '', 'contract.js': '' } })})); }`)
      await checkpoint.rejects(packPlugin(input, '1.0.0', join(root, 'artifact.json')), error)
    }
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('API 10 (local bundle upload routes) requires host artifacts plus Gateway and not the CLI', {category:'unit',reason:'The delegated upload channel is served by Core and staged by Gateway; declaring API 10 must reject either host that predates those routes without inventing a new CLI contract.'},()=>{
  const plugin={componentId:manifest.id,version:manifest.version,hostApi:manifest.hostApi,uiApi:'10'}
  const hosts=[...uiApiHostComponentIds,...uiApiGatewayComponentIds].map(componentId=>({componentId,version:'1.0.30',hostApi:'component-v1',supportedUiApis:['2','3','4','5','6','7','8','9','10']}))
  checkpoint.doesNotThrow(()=>checkUiHostCompatibility([plugin,...hosts]))
  for (const componentId of [...uiApiHostComponentIds,...uiApiGatewayComponentIds]) {
    checkpoint.throws(()=>checkUiHostCompatibility([plugin,...hosts.map(host=>host.componentId===componentId?{...host,supportedUiApis:['2','3','4','5','6','7','8','9']}:host)]),new RegExp(`${componentId}.*does not declare support`))
  }
  checkpoint.throws(()=>checkUiHostCompatibility([plugin,...hosts.filter(host=>host.componentId!=='client-installer')]),/client-installer.*does not declare support/)
  checkpoint.deepEqual(uiApiHostIdsFor('10'),[...uiApiHostComponentIds,...uiApiGatewayComponentIds])
  checkpoint.throws(()=>checkReleaseUiMetadata({componentId:'client-web-gateway',hostApi:'server-v5',supportedUiApis:['10']}),/invalid supported UI APIs/)
  checkpoint.doesNotThrow(()=>checkReleaseUiMetadata({componentId:'client-web-gateway',hostApi:'component-v1',supportedUiApis:['10']}))
})

caseTest('API 9 rejects old Core and CLI artifacts while API 8 keeps its three original hosts', {category:'unit',reason:'Checks digest-metadata admission for new discovery/CLI consumers, including a missing CLI marker, without changing historical UI API semantics.'},()=>{
  const plugin={componentId:manifest.id,version:manifest.version,hostApi:manifest.hostApi,uiApi:'9'},hosts=uiApiCapabilityComponentIds.map(componentId=>({componentId,version:componentId==='client-cli'?'1.0.18':'1.0.30',hostApi:'component-v1',supportedUiApis:componentId==='client-cli'?['9']:['2','3','4','5','6','7','8','9']}))
  checkpoint.doesNotThrow(()=>checkUiHostCompatibility([plugin,...hosts]))
  checkpoint.throws(()=>checkUiHostCompatibility([plugin,...hosts.map(host=>host.componentId==='client-core'?{...host,supportedUiApis:['8']}:host)]),/client-core.*does not declare support/)
  checkpoint.throws(()=>checkUiHostCompatibility([plugin,...hosts.map(host=>host.componentId==='client-cli'?{...host,version:'1.0.17',supportedUiApis:undefined}:host)]),/client-cli.*does not declare support/)
  checkpoint.throws(()=>checkUiHostCompatibility([plugin,...hosts.filter(host=>host.componentId!=='client-cli')]),/client-cli.*does not declare support/)
  checkpoint.doesNotThrow(()=>checkUiHostCompatibility([{...plugin,uiApi:'8'},...hosts.filter(host=>host.componentId!=='client-cli')]))
  checkpoint.deepEqual(uiApiHostIdsFor('8'),uiApiHostComponentIds)
})

caseTest('catalog read validation decouples future UI capability metadata while preserving strict publish and corruption guards', {
  category: 'unit',
  reason: 'Verifies that older Control hosts can read catalogs containing future platform components or future client hostApi values so control-host self-upgrade is not deadlocked, while malformed metadata, corrupt digests, and strict publish checks remain rejected.',
}, () => {
  const digest = 'a'.repeat(64)
  const makeNpmArtifact = (componentId: string, version: string) => {
    const name = npmArtifactName({ kind: 'component', componentId })
    return {
      registry: 'https://registry.example.test/npm-v2/',
      name,
      version,
      integrity: `sha512-${Buffer.alloc(64, 7).toString('base64')}`,
      tarball: `https://registry.example.test/npm-v2/${name}/-/${name.split('/')[1]}-${version}.tgz`,
      releaseFormat: 2 as const,
      description: { sha256: digest, size: 128 },
    }
  }
  const futurePlatform = {
    componentId: 'client-future-bridge', version: '2.0.0', hostApi: 'component-v1', type: 'platform' as const,
    supportedUiApis: ['13'], artifact: 'artifact.json', sha256: digest, publisher: 'icode-teams-official',
    dependencies: [], npmArtifact: makeNpmArtifact('client-future-bridge', '2.0.0'),
  }
  const futureClientPlugin = {
    componentId: 'future-ui-plugin', version: '2.0.0', hostApi: '7', type: 'feature' as const,
    uiApi: '13', artifact: 'artifact.json', sha256: digest, publisher: 'icode-teams-official',
    dependencies: [], npmArtifact: makeNpmArtifact('future-ui-plugin', '2.0.0'),
  }
  const controlHost = {
    componentId: 'control-host', version: '2.0.0', hostApi: 'server-host-v1', type: 'platform' as const,
    artifact: 'artifact.json', sha256: digest, publisher: 'icode-teams-official',
    dependencies: [], npmArtifact: makeNpmArtifact('control-host', '2.0.0'),
  }
  const catalog = {
    schemaVersion: 2,
    revision: 'b'.repeat(64),
    releases: {
      'control-host': { '2.0.0': controlHost },
      'client-future-bridge': { '2.0.0': futurePlatform },
      'future-ui-plugin': { '2.0.0': futureClientPlugin },
    },
    platform: {},
    bootstrap: {},
    features: {},
    combinations: {},
  }

  checkpoint.doesNotThrow(() => checkCatalogReleaseUiMetadata(futurePlatform))
  checkpoint.doesNotThrow(() => checkCatalogReleaseUiMetadata(futureClientPlugin))
  checkpoint.doesNotThrow(() => checkedCatalog(catalog))

  checkpoint.throws(() => checkReleaseUiMetadata(futurePlatform), /invalid supported UI APIs: client-future-bridge/)
  checkpoint.throws(() => checkReleaseUiMetadata(futureClientPlugin), /invalid release UI API: future-ui-plugin/)
  checkpoint.throws(() => checkedCatalog(catalog, { strictUiMetadata: true }), /invalid supported UI APIs: client-future-bridge/)

  for (const badSupported of [[], ['11', '11'], ['011'], [11], '11', ['latest']]) {
    checkpoint.throws(() => checkedCatalog({
      ...catalog,
      releases: { ...catalog.releases, 'client-future-bridge': { '2.0.0': { ...futurePlatform, supportedUiApis: badSupported } } },
    }), /invalid supported UI APIs/)
  }
  checkpoint.throws(() => checkedCatalog({
    ...catalog,
    releases: { ...catalog.releases, 'future-ui-plugin': { '2.0.0': { ...futureClientPlugin, uiApi: 'future' } } },
  }), /invalid release UI API/)
  checkpoint.throws(() => checkedCatalog({
    ...catalog,
    releases: { ...catalog.releases, 'control-host': { '2.0.0': { ...controlHost, sha256: 'not-a-sha256' } } },
  }), /invalid npm release identity/)
  checkpoint.throws(() => checkedCatalog({ ...catalog, schemaVersion: 1 }), /invalid npm release catalog/)
})

for (const uiApi of ['11', '12', '13']) {
  caseTest(`API ${uiApi} requires new UI hosts while retaining the API 9 CLI discovery capability`, {
    category: 'unit', reason: 'Older UI builds cannot supply newer preview or region-probe services and a discovery client still needs its CLI contract.',
  }, () => {
    const plugin = { ...manifest, componentId: manifest.id, uiApi }
    const hosts = uiApiCapabilityComponentIds.map(componentId => ({
      componentId, version: '1.0.0', hostApi: 'component-v1', supportedUiApis: componentId === 'client-cli' ? ['9'] : [uiApi],
    }))
    checkpoint.doesNotThrow(() => checkUiHostCompatibility([plugin, ...hosts]))
    for (const host of hosts) {
      checkpoint.throws(() => checkUiHostCompatibility([plugin, ...hosts.filter(item => item !== host)]), /does not declare support/)
    }
    const previous = uiApi === '13' ? ['9', '10', '11', '12'] : uiApi === '12' ? ['9', '10', '11'] : ['9', '10']
    checkpoint.throws(() => checkUiHostCompatibility([plugin, ...hosts.map(h => h.componentId === 'client-ui' ? { ...h, supportedUiApis: previous } : h)]), /client-ui.*does not declare support/)
  })
}

caseTest('client host contract compatibility enforces Core, Web Gateway and platform plugin lockstep without hardcoding plugin IDs', {
  category: 'unit',
  reason: 'Verifies declarative clientHostContractVersion and hostContracts projection, release metadata validation, mixed-version rejection across Core/Gateway/platform capability plugins, and singleton hostContract uniqueness.',
}, () => {
  const synthAccountManifest = {
    id: 'synth-account',
    version: '1.0.0',
    hostApi: '5',
    ui: 'ui.js',
    uiApi: '8',
    business: 'business.js',
    contract: 'contract.js',
    sourceKind: 'teams' as const,
    pluginScope: { layer: 'platform' as const, id: 'synth-account' },
    clientInstall: { default: true, platforms: ['linux-x64' as const], capabilities: ['account'] },
    hostOnlyActions: ['market-credential', 'content-credential'],
    hostIdentity: {
      contractVersion: 1 as const,
      statusAction: 'status',
      contentCredentialAction: 'content-credential',
      marketCredentialAction: 'market-credential',
      identityMutationActions: ['login', 'logout'],
    },
    remoteDelegation: { contractVersion: 1 as const, channel: 'account' as const, excludeFromStandaloneMigration: true as const },
  }
  const synthAuthManifest = {
    id: 'synth-auth',
    version: '1.0.0',
    hostApi: '4',
    business: 'business.js',
    contract: 'contract.js',
    sourceKind: 'teams' as const,
    pluginScope: { layer: 'platform' as const, id: 'synth-auth' },
    clientInstall: { default: true, platforms: ['linux-x64' as const], capabilities: ['auth'] },
    remoteDelegation: { contractVersion: 1 as const, channel: 'auth' as const, excludeFromStandaloneMigration: true as const },
  }
  const accountRelease = describePlugin(Buffer.from(JSON.stringify({ manifest: synthAccountManifest })), publication)
  const authRelease = describePlugin(Buffer.from(JSON.stringify({ manifest: synthAuthManifest })), publication)
  checkpoint.deepEqual(accountRelease.hostContracts, ['host-identity', 'remote-delegation:account'])
  checkpoint.deepEqual(authRelease.hostContracts, ['remote-delegation:auth'])
  checkpoint.deepEqual(derivePluginHostContracts(synthAccountManifest), ['host-identity', 'remote-delegation:account'])
  checkpoint.throws(() => checkPluginReleaseMetadata(synthAccountManifest, { ...accountRelease, hostContracts: undefined }), /release host contracts differ/)
  checkpoint.throws(() => checkPluginReleaseMetadata(synthAccountManifest, { ...accountRelease, hostContracts: ['host-identity'] }), /release host contracts differ/)
  checkpoint.throws(() => checkPlatformClientHostContractMetadata({ clientHostContractVersion: 1 }, { componentId: 'client-core', clientHostContractVersion: undefined }), /client host contract version differs/)
  checkpoint.throws(() => checkReleaseClientHostContracts({ componentId: 'client-ui', hostApi: 'component-v1', clientHostContractVersion: 1 }), /invalid client host contract version/)

  const newCore = { componentId: 'client-core', version: '2.0.0', hostApi: 'component-v1', clientHostContractVersion: CLIENT_HOST_CONTRACT_VERSION }
  const oldCore = { componentId: 'client-core', version: '1.0.0', hostApi: 'component-v1' }
  const newGateway = { componentId: 'client-web-gateway', version: '2.0.0', hostApi: 'component-v1', clientHostContractVersion: CLIENT_HOST_CONTRACT_VERSION }
  const oldGateway = { componentId: 'client-web-gateway', version: '1.0.0', hostApi: 'component-v1' }
  const legacyAccount = { componentId: 'synth-account', version: '0.9.0', hostApi: '5', clientInstall: { capabilities: ['account'] } }
  const legacyAuth = { componentId: 'synth-auth', version: '0.9.0', hostApi: '4', clientInstall: { capabilities: ['auth'] } }

  checkpoint.doesNotThrow(() => checkClientHostContractCompatibility([newCore, newGateway, accountRelease, authRelease]))
  checkpoint.doesNotThrow(() => checkClientHostContractCompatibility([oldCore, oldGateway, legacyAccount, legacyAuth]))

  checkpoint.throws(() => checkClientHostContractCompatibility([newCore, oldGateway, accountRelease, authRelease]), /requires client-web-gateway with clientHostContractVersion 1/)
  checkpoint.throws(() => checkClientHostContractCompatibility([oldCore, newGateway, accountRelease, authRelease]), /requires client-core with clientHostContractVersion 1/)

  checkpoint.throws(() => checkClientHostContractCompatibility([newCore, newGateway, legacyAccount, authRelease]), /capability 'account'.*host-identity, remote-delegation:account/)
  checkpoint.throws(() => checkClientHostContractCompatibility([newCore, newGateway, accountRelease, legacyAuth]), /capability 'auth'.*remote-delegation:auth/)
  checkpoint.throws(() => checkClientHostContractCompatibility([oldCore, oldGateway, accountRelease, authRelease]), /synth-account@1\.0\.0 requires client-core with clientHostContractVersion 1/)

  checkpoint.throws(() => checkClientHostContractCompatibility([
    newCore,
    newGateway,
    accountRelease,
    { ...accountRelease, componentId: 'duplicate-account' },
  ]), /duplicate plugin host contract host-identity/)

  const newInstaller = { componentId: 'client-installer', version: '2.0.0', hostApi: 'component-v1', windowsEnvHelperProtocol: WINDOWS_ENV_HELPER_PROTOCOL }
  const oldInstaller = { componentId: 'client-installer', version: '1.0.0', hostApi: 'component-v1' }
  const envCore = { ...newCore, requiresWindowsEnvHelperProtocol: WINDOWS_ENV_HELPER_PROTOCOL }
  const envDaemon = { componentId: 'client-daemon', version: '2.0.0', hostApi: 'component-v1', requiresWindowsEnvHelperProtocol: WINDOWS_ENV_HELPER_PROTOCOL }
  const envPlugin = describePlugin(Buffer.from(JSON.stringify({
    manifest: { ...synthAuthManifest, id: 'synth-env-plugin', business: 'business.mjs' },
    files: { 'business.mjs': `export const msg = ${JSON.stringify(WINDOWS_ENV_HELPER_BUNDLE_MARKER)}` },
  })), publication)
  const plainPlugin = describePlugin(Buffer.from(JSON.stringify({
    manifest: { ...synthAuthManifest, id: 'synth-plain-plugin', business: 'business.mjs' },
    files: { 'business.mjs': 'export const ok = true' },
  })), publication)
  checkpoint.equal(envPlugin.requiresWindowsEnvHelperProtocol, WINDOWS_ENV_HELPER_PROTOCOL)
  checkpoint.equal(plainPlugin.requiresWindowsEnvHelperProtocol, undefined)
  checkpoint.doesNotThrow(() => checkClientHostContractCompatibility([newInstaller, envCore, envDaemon, newGateway, accountRelease, envPlugin]))
  checkpoint.throws(() => checkClientHostContractCompatibility([oldInstaller, envCore, newGateway, accountRelease, authRelease]), /client-core@2\.0\.0 requires client-installer with windowsEnvHelperProtocol 1/)
  checkpoint.throws(() => checkClientHostContractCompatibility([oldInstaller, newCore, envDaemon, newGateway, accountRelease, authRelease]), /client-daemon@2\.0\.0 requires client-installer with windowsEnvHelperProtocol 1/)
  checkpoint.throws(() => checkClientHostContractCompatibility([oldInstaller, newCore, newGateway, accountRelease, envPlugin]), /synth-env-plugin@1\.0\.0 requires client-installer with windowsEnvHelperProtocol 1/)
  checkpoint.throws(() => checkPlatformClientHostContractMetadata({ windowsEnvHelperProtocol: 1 }, { componentId: 'client-installer', windowsEnvHelperProtocol: undefined }), /Windows environment helper protocol differs/)
  checkpoint.throws(() => checkReleaseClientHostContracts({ componentId: 'client-ui', hostApi: 'component-v1', windowsEnvHelperProtocol: 1 }), /invalid Windows environment helper protocol/)
})
