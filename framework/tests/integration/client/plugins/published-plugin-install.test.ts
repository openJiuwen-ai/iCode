// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { SUPPORTED_UI_API_VERSIONS } from '../../../../client/ui/src/contracts/ui.js'
import { uiApiHostIdsFor } from '../../../../../engineering/release/contracts/ui-api.js'
import { CLIENT_HOST_CONTRACT_VERSION, WINDOWS_ENV_HELPER_PROTOCOL, clientHostContractComponentIds, windowsEnvHelperConsumerPlatformIds } from '../../../../../engineering/release/contracts/client-host-contracts.js'
import { createBusinessHost } from '../../../../service/business-host/src/runtime/server.js'
import { testPgOptions, resetPluginStores } from '../../../../../engineering/testing/service-pg.js'
import { readBootstrapCandidates } from '../../../../../operations/applications/deployment/install/server/bootstrap-candidates.js'
import { requestJson } from '../../../../shared/http/http.js'
import { commitPublicationBatch } from '../../../../../engineering/release/src/publication-commit.js'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { bindObservedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { controlFlow } from '../../../../../operations/tests/support/applications/deployment/control-flow.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createServer } from 'node:http'
import { packPlugin } from '../../../../../engineering/release/build/plugin.js'
import { clientPlatformIds } from '../../../../../engineering/release/contracts/client-platform.js'
import { clientInstallPlatforms } from '../../../../../engineering/release/contracts/client-install.js'
import { combinationId } from '../../../../../engineering/release/src/release-combination.js'
import type { CombinationMember } from '../../../../../engineering/release/contracts/release-combination.js'
import { preparePublicationBatch } from "../../../../../engineering/release/src/publication-batch.js";
import { clientInstallCatalog } from '../../../../../engineering/release/archive/client-install-catalog.js'
import { createTeamsServer } from '../../../../../console/src/server.js'
import { readInstallPlan, downloadInstallPlan } from '../../../../client/installation/src/client-install.js'
import { installPlanPlugins } from '../../../../client/installation/src/install-plan-plugins.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import declaredVersions from '../../../../../engineering/release/versions.json' with { type: 'json' }
import { closeTestServer } from '../../../../../engineering/testing/http-server.js'

const exec = promisify(execFile)
const defaultClientPlugins = ['account-access', 'agent-adapter-agy', 'agent-adapter-claude-code', 'agent-adapter-codex', 'agent-adapter-dsh', 'agent-adapter-icode', 'agent-adapter-opencode', 'agent-adapter-pi', 'agent-execution', 'agent-management', 'agent-resources', 'auth-management', 'hook-management', 'hook-writer-git', 'mcp-market', 'skill-market', 'team-groups']
const expectedClientPlugins = [...defaultClientPlugins, 'project-management'].sort()
const plugins = [
  ['business/foundation/account-access/src/client/pack.ts', 'packAccountAccess'],
  ['business/foundation/auth-management/src/client/pack.ts', 'packAuthManagement'],
  ['business/foundation/team-groups/src/client/pack.ts', 'packTeamGroups'],
  ['business/domain/agent-adapter-icode/pack.ts', 'packAgentAdapterIcode'],
  ['business/foundation/agent-management/src/client/pack.ts', 'packAgentManagement'],
  ['business/domain/agent-resources/pack.ts', 'packAgentResources'],
  ['business/foundation/project-management/pack.ts', 'packProjectManagement'],
  ['business/domain/agent-adapter-opencode/pack.ts', 'packAgentAdapterOpenCode'],
  ['business/domain/agent-adapter-codex/pack.ts', 'packAgentAdapterCodex'],
  ['business/domain/agent-adapter-pi/pack.ts', 'packAgentAdapterPi'],
  ['business/domain/agent-adapter-dsh/pack.ts', 'packAgentAdapterDsh'],
  ['business/domain/agent-adapter-claude-code/pack.ts', 'packAgentAdapterClaudeCode'],
  ['business/domain/agent-adapter-agy/pack.ts', 'packAgentAdapterAgy'],
  ['business/domain/hook-writer-git/pack.ts', 'packHookWriterGit'],
  ['business/foundation/hook-management/pack.ts', 'packHookManagement'],
  ['business/foundation/agent-execution/pack.ts', 'packAgentExecution'],
  ['business/domain/mcp-market/pack.ts', 'packMcpMarket'],
  ['business/domain/skill-market/pack.ts', 'packSkillMarket'],
  ['business/foundation/account-access/src/service/pack.ts', 'packAccountService'],
  ['business/foundation/auth-management/src/service/pack.ts', 'packAuthManagementService'],
  ['business/foundation/team-groups/src/service/pack.ts', 'packTeamGroupsService'],
  ['business/foundation/project-management/pack.ts', 'packProjectManagementService'],
  ['business/domain/agent-adapter-icode/src/service/pack.ts', 'packChrysReleaseCatalog'],
  ['business/domain/agent-resources/pack.ts', 'packAgentResourcesService'],
] as const

flowTest('published default plugin artifacts survive Control planning, verified downloads and offline installation', { category: 'business' }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-published-install-'))
  const version = '1.0.0', source = { ref: 'main', commit: 'a'.repeat(40) }, builtAt = '2026-09-20T00:00:00Z'
  const archive = createServer(async (request, response) => {
    const digest = request.url?.match(/^\/client-artifacts\/sha256\/([a-f0-9]{64})$/)?.[1]
    if (!digest) return response.writeHead(404).end()
    try { response.end(await readFile(join(root, 'client-sha256', digest))) }
    catch { response.writeHead(404).end() }
  })
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  let service: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  const serviceArtifacts: Array<{ release: ReleaseManifest; bytes: Buffer }> = []
  const serviceEnvironment = { ICODE_CHRYS_ARCHIVE_SYNC_ENABLED: 'false', ICODE_CHRYS_ARCHIVE_ORIGIN: 'https://archive.example.invalid',
    ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE: join(root, 'chrys-key'), ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE: join(root, 'chrys-token') }
  const previousEnvironment = Object.fromEntries(Object.keys(serviceEnvironment).map(key => [key, process.env[key]]))
  Object.assign(process.env, serviceEnvironment)
  await writeFile(serviceEnvironment.ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE, 'a'.repeat(43))
  await writeFile(serviceEnvironment.ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE, 'fixture-token')
  try {
    const releases = join(root, 'releases'), members: CombinationMember[] = []
    const publish = async (file: string, id: string, componentVersion = version) => {
      await exec(process.execPath, ['--import', 'tsx', 'engineering/release/publish-release.ts', '--assemble-only', componentVersion, file, id], {
        env: { ...process.env, ICODE_RELEASE_DIR: releases, ICODE_ARTIFACT_ARCHIVE_DIR: join(root, 'sha256'), ICODE_GIT_REF: source.ref, ICODE_GIT_COMMIT: source.commit, ICODE_BUILD_TIME: builtAt },
      })
      const bytes = await readFile(join(releases, id, componentVersion, 'manifest.json'))
      const release = JSON.parse(bytes.toString()) as ReleaseManifest
      if (release.hostApi.startsWith('server-v')) serviceArtifacts.push({ release, bytes: await readFile(file) })
      members.push({ componentId: id, version: componentVersion, sha256: release.sha256, metadataSha256: sha256(bytes), source: release.source!, builtAt: release.builtAt!, hostApi: release.hostApi, dependencies: release.dependencies ?? [] })
    }
    for (const [module, exportName] of plugins) {
      const componentVersion = exportName === 'packAccountService' ? declaredVersions.components['account-access-server']
        : exportName === 'packAccountAccess' ? declaredVersions.components['account-access']
        : exportName === 'packAuthManagement' ? declaredVersions.components['auth-management']
        : exportName === 'packTeamGroups' ? declaredVersions.components['team-groups']
        : exportName === 'packTeamGroupsService' ? declaredVersions.components['team-groups-server']
        : exportName === 'packAgentExecution' ? declaredVersions.components['agent-execution']
        : exportName === 'packAgentManagement' ? declaredVersions.components['agent-management']
        : exportName === 'packAgentResources' ? declaredVersions.components['agent-resources']
        : exportName === 'packAgentResourcesService' ? declaredVersions.components['agent-resources-server']
        : exportName === 'packProjectManagement' ? declaredVersions.components['project-management']
        : exportName === 'packProjectManagementService' ? declaredVersions.components['project-management-server']
        : exportName === 'packAgentAdapterIcode' ? declaredVersions.components['agent-adapter-icode']
        : exportName === 'packAgentAdapterCodex' ? declaredVersions.components['agent-adapter-codex']
        : exportName === 'packAgentAdapterOpenCode' ? declaredVersions.components['agent-adapter-opencode']
        : exportName === 'packAgentAdapterPi' ? declaredVersions.components['agent-adapter-pi']
        : exportName === 'packAgentAdapterDsh' ? declaredVersions.components['agent-adapter-dsh']
        : exportName === 'packAgentAdapterClaudeCode' ? declaredVersions.components['agent-adapter-claude-code']
        : exportName === 'packAgentAdapterAgy' ? declaredVersions.components['agent-adapter-agy']
        : exportName === 'packMcpMarket' ? declaredVersions.components['mcp-market']
        : exportName === 'packSkillMarket' ? declaredVersions.components['skill-market']

        : exportName === 'packChrysReleaseCatalog' ? declaredVersions.components['chrys-release-catalog-server'] : version
      const packed = await packPlugin({ module: resolve(module), exportName }, componentVersion, join(root, exportName + '.json'))
      await publish(packed.file, packed.componentId, componentVersion)
    }
    for (const id of clientPlatformIds) {
      const file = join(root, id + '.json')
      const componentVersion = (id === 'client-core' || id === 'client-cli') ? declaredVersions.components[id] : version
      const supportedUiApis = SUPPORTED_UI_API_VERSIONS.filter(api => uiApiHostIdsFor(api).some(host => host === id))
      const clientHostContractVersion = clientHostContractComponentIds.some(host => host === id) ? CLIENT_HOST_CONTRACT_VERSION : undefined
      const windowsEnvHelperProtocol = id === 'client-installer' ? WINDOWS_ENV_HELPER_PROTOCOL : undefined
      const requiresWindowsEnvHelperProtocol = windowsEnvHelperConsumerPlatformIds.some(host => host === id) ? WINDOWS_ENV_HELPER_PROTOCOL : undefined
      await writeFile(file, JSON.stringify({
        componentId: id,
        version: componentVersion,
        ...(supportedUiApis.length ? { supportedUiApis } : {}),
        ...(clientHostContractVersion !== undefined ? { clientHostContractVersion } : {}),
        ...(windowsEnvHelperProtocol !== undefined ? { windowsEnvHelperProtocol } : {}),
        ...(requiresWindowsEnvHelperProtocol !== undefined ? { requiresWindowsEnvHelperProtocol } : {}),
        files: {},
      }))
      await publish(file, id, componentVersion)
    }
    const transport = Buffer.from('transport fixture'), proof = { size: transport.length, sha256: sha256(transport) }
    await writeFile(join(root, 'client-sha256', proof.sha256), transport)
    await writeFile(join(root, 'sha256', proof.sha256), transport)
    const bom = { product: 'icode-teams-client', version, components: clientPlatformIds.map(componentId => ({ componentId, version: members.find(member => member.componentId === componentId)!.version })), bootstrap: { hostApis: ['2', '3', '4', '5', '6'], requiredCapabilities: ['account'], requiredRuntimes: [] } }
    const bootstrap = { schemaVersion: 1, version, maturity: 'stable', source, builtAt, nodeVersion: process.versions.node, bom,
      platforms: Object.fromEntries(clientInstallPlatforms.map(platform => [platform, { files: Object.fromEntries(['app.zip', 'SHA256SUMS.txt', platform === 'win32-x64' ? 'runtime.zip' : 'runtime.tar.gz'].map(name => [name, proof])) }])) }
    for (const [platform, entry] of Object.entries(bootstrap.platforms)) {
      const directory = join(releases, 'bootstrap', version, platform); await mkdir(directory, { recursive: true })
      for (const name of Object.keys(entry.files)) await writeFile(join(directory, name), transport)
    }
    const description = Buffer.from(JSON.stringify(bootstrap))
    await writeFile(join(releases, 'bootstrap', version, 'manifest.json'), description)
    members.push({ componentId: 'bootstrap', version, sha256: sha256(description), metadataSha256: sha256(description), source, builtAt, hostApi: 'package-v1', dependencies: [] })
    const content = { schemaVersion: 1 as const, channel: 'prod' as const, source, version, scope: 'client-full', operationKey: 'b'.repeat(64), projectDefault: true, createdAt: builtAt, members, runtimes: [] }
    await commitPublicationBatch(root, await preparePublicationBatch(root, { scope: 'client-full', version, sourceCommit: source.commit, components: members.map(member => member.componentId), componentVersions: Object.fromEntries(members.filter(member => member.version !== version).map(member => [member.componentId, member.version])), combination: { ...content, id: combinationId(content) } }))
    await new Promise<void>(ready => archive.listen(0, '127.0.0.1', ready))
    const origin = `http://127.0.0.1:${(archive.address() as { port: number }).port}`
    await resetPluginStores()
    service = await createBusinessHost({ dataDir: join(root, 'service'), token: 'management', callToken: 'calls', authorizerComponentId: 'account-access-server', controlUrl: 'http://127.0.0.1:1', pg: testPgOptions() })
    await mkdir(join(root, 'bootstrap'))
    await writeFile(join(root, 'server-install.json'), JSON.stringify({ schemaVersion: 2, initialization: ['control-host', 'business-host', ...serviceArtifacts.map(item => item.release.componentId)] }))
    for (const item of serviceArtifacts) {
      await writeFile(join(root, 'bootstrap', `${item.release.componentId}.json`), item.bytes)
      await writeFile(join(root, 'bootstrap', `${item.release.componentId}.release.json`), JSON.stringify(item.release))
    }
    for (const item of await readBootstrapCandidates(root)) await requestJson(`${service.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer management', 'content-type': 'application/json' }, body: JSON.stringify({ release: item.release, artifact: item.bytes.toString('base64') }) })
    control = await createTeamsServer({ environmentPlugins: { defaults: defaultClientPlugins, disabled: [], config: {} }, businessUrl: service.url, businessToken: 'management', dataFile: join(root, 'control.json'), artifactArchiveDir: root, artifactArchiveOrigin: origin, artifactArchiveSigningKey: 'a'.repeat(43), deploymentEnvironment: 'test', localReleaseSource: {
      catalog: platform => clientInstallCatalog(releases, join(root, 'client-sha256'), platform!),
      artifact: async () => { throw new Error('installer must use public digest downloads') },
    } })
    const platform = `${process.platform}-${process.arch}`
    const http = controlFlow(flow, () => control!)
    const file = join(root, 'plan.json')
    await http.request(`/api/bootstrap/install-plan.json?platform=${platform}`, {}, { status: 200 }, async (assert: Assertions, response) => {
      const plan = await response.json()
      assert.deepEqual(plan.artifacts.filter((item: { type: string }) => item.type === 'feature').map((item: { componentId: string }) => item.componentId).sort(), expectedClientPlugins)
      assert.ok(plan.artifacts.filter((item: { type: string }) => item.type === 'feature').every((item: { sourceKind: string }) => item.sourceKind === 'teams'))
      await writeFile(file, JSON.stringify(plan))
    })
    const plan = await readInstallPlan(file, 'test'), downloads = join(root, 'downloads'), dataDir = join(root, 'client')
    await downloadInstallPlan(plan, downloads)
    await closeTestServer(archive)
    let records: TelemetryRecord[] = []
    const operation = bindObservedOperation(flow, () => records, { name: 'client.install.plugins', componentId: 'client-install', terminal: 'ok', checkpoints: {
      result: { event: 'client.install.plugins.inventory_verified', attributes: { planned: expectedClientPlugins.length, components: expectedClientPlugins.length } },
    } })
    await operation.checkpoint('result', (assert: Assertions) => operation.run(async () => {
      try {
        const installed = await installPlanPlugins({ plan, downloads, dataDir, businessUrl: control!.url, nodeId: 'pending-device', pending: true })
        assert.deepEqual(installed.map(item => item.id).sort(), expectedClientPlugins)
        assert.ok(installed.every(item => item.health === 'pending' && item.version === members.find(member => member.componentId === item.id)?.version))
      } finally { records = (await readFile(join(dataDir, 'install-telemetry.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line)) }
    }))
  } finally {
    await control?.close()
    await service?.close()
    for (const [key, value] of Object.entries(previousEnvironment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    if (archive.listening) await closeTestServer(archive)
    await rm(root, { recursive: true, force: true })
  }
})
