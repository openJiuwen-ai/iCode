// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { WINDOWS_ENV_HELPER_BUNDLE_MARKER, WINDOWS_ENV_HELPER_PROTOCOL, derivePluginHostContracts } from '../../../../engineering/release/contracts/client-host-contracts.js'
import { readPlatformInventory, verifyPlatformComponent } from '../../../client/installation/src/platform-component-store.js'
import { packHookWriterGit } from '../../../../business/domain/hook-writer-git/pack.js'
import { packHookManagement } from '../../../../business/foundation/hook-management/pack.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { packAgentManagement } from '../../../../business/foundation/agent-management/src/client/pack.js'
import { packAgentAdapterIcode } from '../../../../business/domain/agent-adapter-icode/pack.js'
import { packAgentAdapterCodex } from '../../../../business/domain/agent-adapter-codex/pack.js'
import { packAgentAdapterOpenCode } from '../../../../business/domain/agent-adapter-opencode/pack.js'
import { packAgentAdapterPi } from '../../../../business/domain/agent-adapter-pi/pack.js'
import { packAgentAdapterDsh } from '../../../../business/domain/agent-adapter-dsh/pack.js'
import { packAgentAdapterClaudeCode } from '../../../../business/domain/agent-adapter-claude-code/pack.js'
import { packAgentAdapterAgy } from '../../../../business/domain/agent-adapter-agy/pack.js'
import { packAgentExecution } from '../../../../business/foundation/agent-execution/pack.js'
import { packAccountAccess } from '../../../../business/foundation/account-access/src/client/pack.js'
import { installPlanPlugins } from '../../../client/installation/src/install-plan-plugins.js'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { startDaemon } from '../../../client/daemon/src/runtime.js'
import { startCustomExtensionSampleSource } from '../../../client/core/examples/extensions/sample-source.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import type { NodeRegistration, NodeState } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../../business/foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { requestJson } from '../../../shared/http/http.js'
import { ensureDemoReleaseKeys, sha256 } from '../../../../engineering/release/src/releases.js'
import { bindObservedOperation } from '../../../../engineering/testing/observed-operation-flow.js'
import { traceHeaders } from '../../../../observability/telemetry/src/telemetry.js'
import { publishedOperation } from '../../../../operations/tests/support/applications/deployment/published-operation.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function eventually<T>(assertions: Assertions, read: () => Promise<T>, ready: (value: T) => boolean, timeout = 10_000): Promise<T> {
  const deadline = Date.now() + timeout
  let value = await read()
  while (!ready(value) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50))
    value = await read()
  }
  assertions.ok(ready(value), `condition was not met: ${JSON.stringify(value)}`)
  return value
}

flowTest('H5, MiniApp and Agent Tool Providers reach inventory and trace through a real client', { category: 'business', timeout: 30_000 }, async flow => {
  const root = await mkdtemp(join(tmpdir(), 'icode-extension-e2e-'))
  let boundRecords: TelemetryRecord[] = []
  const observed = bindObservedOperation(flow, () => boundRecords, { name: 'control.http.request', componentId: 'teams-server', terminal: 'ok',
    checkpoints: { inventory: { event: 'http.request.result', attributes: { 'url.path': '/api/nodes', 'http.request.method': 'GET', 'http.response.status_code': 200, outcome: 'ok' } } },
  })
  await observed.checkpoint('inventory', async (checkpoint: Assertions) => {
  const keys = await ensureDemoReleaseKeys(join(root, 'private.pem'), join(root, 'public.pem'))
  const teams = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'server.json'), releaseDir: join(root, 'releases') })
  const source = await startCustomExtensionSampleSource({ privateKey: keys.privateKey, dataDir: join(root, 'source') })
  const post = <T>(path: string, body: unknown, bearer?: string) => requestJson<T>(`${teams.url}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body),
  })
  const session = await post<Session>('/api/admin/bootstrap', { username: 'extension-owner', password: 'extension-password' })
  const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'extension-node', platform: process.platform }, session.accessToken)
  const corePort = await freePort()
  const localCredential = 'extension-local-credential'
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined
  try {
  const downloads = join(root, 'downloads')
  await mkdir(downloads)
  const bundles = await Promise.all([
    packAccountAccess('1.0.0',join(downloads,'account-access.json')),
    packAgentAdapterIcode(declaredVersions.components['agent-adapter-icode'],join(downloads,'agent-adapter-icode.json')),
    packAgentAdapterCodex(declaredVersions.components['agent-adapter-codex'],join(downloads,'agent-adapter-codex.json')),
    packAgentAdapterOpenCode(declaredVersions.components['agent-adapter-opencode'],join(downloads,'agent-adapter-opencode.json')),
    packAgentAdapterPi(declaredVersions.components['agent-adapter-pi'],join(downloads,'agent-adapter-pi.json')),
    packAgentAdapterDsh(declaredVersions.components['agent-adapter-dsh'],join(downloads,'agent-adapter-dsh.json')),
    packAgentAdapterClaudeCode(declaredVersions.components['agent-adapter-claude-code'],join(downloads,'agent-adapter-claude-code.json')),
    packAgentAdapterAgy(declaredVersions.components['agent-adapter-agy'],join(downloads,'agent-adapter-agy.json')),
    packHookWriterGit('1.0.0',join(downloads,'hook-writer-git.json')),
    packHookManagement('1.0.0',join(downloads,'hook-management.json')),
    packAgentExecution(declaredVersions.components['agent-execution'],join(downloads,'agent-execution.json')),
    packAgentManagement(declaredVersions.components['agent-management'],join(downloads,'agent-management.json')),
  ])
  const artifacts = await Promise.all(bundles.map(async bundle => {
    bundle.manifest.sourceKind = 'teams'
    const bytes = Buffer.from(JSON.stringify(bundle)), digest = sha256(bytes)
    await writeFile(join(downloads, digest), bytes)
    const hostContracts = derivePluginHostContracts(bundle.manifest)
    const businessBundle = typeof bundle.manifest.business === 'string' ? bundle.files[bundle.manifest.business] : undefined
    const requiresWindowsEnvHelperProtocol = typeof businessBundle === 'string' && businessBundle.includes(WINDOWS_ENV_HELPER_BUNDLE_MARKER)
      ? WINDOWS_ENV_HELPER_PROTOCOL
      : undefined
    return { componentId: bundle.manifest.id, version: bundle.manifest.version, publisher: 'icode-teams-official', type: 'feature' as const, sourceKind: 'teams' as const, hostApi: bundle.manifest.hostApi, ...(bundle.manifest.uiApi === undefined ? {} : { uiApi: bundle.manifest.uiApi }),
      ...(hostContracts === undefined ? {} : { hostContracts }),
      ...(requiresWindowsEnvHelperProtocol === undefined ? {} : { requiresWindowsEnvHelperProtocol }), dependencies: bundle.manifest.dependencies ?? [], ...(bundle.manifest.startup === undefined ? {} : { startup: bundle.manifest.startup }), url: `${teams.url}/unused`, size: bytes.length, sha256: digest }
  }))
  const dataDir = join(root, 'client')
  await installClientPlatformFixture(dataDir, {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
  const platforms = await Promise.all((await readPlatformInventory(dataDir)).components.map(async reference => {
    const verified = await verifyPlatformComponent(dataDir, reference)
    return { ...reference, type: 'platform' as const, hostApi: 'component-v1', publisher: 'fixture', dependencies: [], url: `${teams.url}/unused`, size: verified.size,
      ...(verified.supportedUiApis ? { supportedUiApis: verified.supportedUiApis } : {}),
      ...(verified.clientHostContractVersion !== undefined ? { clientHostContractVersion: verified.clientHostContractVersion } : {}),
      ...(verified.windowsEnvHelperProtocol !== undefined ? { windowsEnvHelperProtocol: verified.windowsEnvHelperProtocol } : {}),
      ...(verified.requiresWindowsEnvHelperProtocol !== undefined ? { requiresWindowsEnvHelperProtocol: verified.requiresWindowsEnvHelperProtocol } : {}) }
  }))
  await installPlanPlugins({ dataDir: join(root, 'client'), downloads, businessUrl: teams.url, nodeId: node.nodeId, pending: false,
    plan: { schemaVersion: 2, planId: 'a'.repeat(64), environment: 'test', platform: 'linux-x64', version: '1.0.0', artifacts: [...platforms, ...artifacts] },
  })
  const retainedInstallation = { id: '11111111-1111-4111-8111-111111111111', kind: 'cli', entry: process.execPath, target: process.execPath, checkedAt: '2026-10-23T00:00:00Z', status: 'ready' }
  const managementData = join(root, 'client', 'plugins', 'agent-management', 'data')
  await mkdir(managementData, { recursive: true })
  await writeFile(join(managementData, 'agent-instances.json'), JSON.stringify([{ adapterId: 'codex', installation: retainedInstallation }]))
  daemon = await startDaemon({
    port: 0, corePort, credential: localCredential, serverUrl: teams.url, nodeId: node.nodeId, nodeCredential: node.credential,
    heartbeatMs: 50, telemetryFlushMs: 20, dataDir: join(root, 'client'), releasePublicKey: keys.publicKey,
  })
  const coreUrl = `http://127.0.0.1:${corePort}`
  const core = async (path: string, body?: unknown) => {
    const response = await fetch(`${coreUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${localCredential}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return { response, value: await response.json() }
  }
    await eventually(checkpoint, async () => daemon!.state().status, status => status === 'running')
    await eventually(checkpoint, () => core('/api/install/readiness'), result => result.response.ok && result.value.businessReady === true)
    await eventually(checkpoint, () => core('/api/components'), result => result.response.ok && ['account-access','agent-management','agent-execution'].every(id => result.value.components.some((item: { id: string; health: string }) => item.id === id && item.health === 'healthy')))
    checkpoint.equal((await core('/api/extensions/install', { type: 'h5', source: source.h5Source })).response.status, 200)
    checkpoint.equal((await core('/api/extensions/install', { type: 'miniapp', source: source.miniAppSource })).response.status, 200)

    const providers = await core('/api/bundles/agent-management/call', { action: 'adapter.list' })
    checkpoint.equal(providers.response.status, 200, JSON.stringify(providers.value))
    checkpoint.deepEqual(providers.value.result.adapters.map((item: { id: string }) => item.id), ['chrys', 'codex', 'opencode', 'pi', 'dsh', 'claude-code', 'agy'])
    const attachmentCall = (command: unknown) => core('/api/bundles/agent-management/call', { action: 'adapter.call', adapterId: 'codex', command })
    const removed = await attachmentCall({ action: 'attachment.remove', id: retainedInstallation.id })
    checkpoint.equal(removed.response.status, 200)
    checkpoint.deepEqual(removed.value.result, { id: retainedInstallation.id, attached: false })
    checkpoint.deepEqual((await attachmentCall({ action: 'instance.list' })).value.result.installations, [])
    checkpoint.deepEqual((await attachmentCall({ action: 'instance.list', includeRemoved: true })).value.result.installations, [retainedInstallation])

    const origin = new URL(source.h5Source).origin
    const bridge = await core('/api/extensions/sample-h5-dashboard/bridge', {
      origin, message: { protocol: 'icode-teams', version: 1, id: 'e2e-bridge', method: 'client.state.read', params: {} },
    })
    checkpoint.equal(bridge.response.status, 200)

    const nodes = () => requestJson<NodeState[]>(`${teams.url}/api/nodes`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    await eventually(checkpoint, nodes, values => ['sample-h5-dashboard','sample-miniapp-status','agent-management','agent-execution','agent-adapter-icode','agent-adapter-codex','agent-adapter-opencode','agent-adapter-pi','agent-adapter-dsh','agent-adapter-claude-code','agent-adapter-agy'].every(id => values[0]?.components.some(component => component.id === id)))
    const evidence = () => requestJson<TelemetryRecord[]>(`${teams.url}/api/telemetry?nodeId=${node.nodeId}&componentId=sample-h5-dashboard&action=bridge%3Aclient.state.read`, { headers: { authorization: `Bearer ${session.accessToken}` } })
    await eventually(checkpoint, evidence, records => records.some(record => record.attributes?.extensionType === 'h5'))

    const before = daemon.state().corePid
    const operation = daemon.context.get('process-supervisor') as { restartCore(): Promise<{ oldPid: number, newPid: number }> }
    const restarted = await operation.restartCore()
    checkpoint.equal(restarted.oldPid, before)
    await eventually(checkpoint, () => core('/api/install/readiness'), result => result.response.ok && result.value.businessReady === true)
    await eventually(checkpoint, () => core('/api/extensions').then(result => result.value.extensions), values => values.some((item: { id: string }) => item.id === 'sample-miniapp-status'))
    const restored = await core('/api/bundles/agent-management/call', { action: 'adapter.list' })
    checkpoint.deepEqual(restored.value.result.adapters.map((item: { id: string }) => item.id), ['chrys', 'codex', 'opencode', 'pi', 'dsh', 'claude-code', 'agy'])
    checkpoint.deepEqual((await attachmentCall({ action: 'attachment.list' })).value.result.removed, [retainedInstallation.id])
    checkpoint.deepEqual((await attachmentCall({ action: 'instance.list' })).value.result.installations, [])
    const added = await attachmentCall({ action: 'attachment.add', id: retainedInstallation.id })
    checkpoint.equal(added.response.status, 200)
    checkpoint.deepEqual(added.value.result, { id: retainedInstallation.id, attached: true })
    checkpoint.deepEqual((await attachmentCall({ action: 'instance.list' })).value.result.installations, [retainedInstallation])
    await observed.run(async () => {
      const headers: Record<string, string> = { authorization: `Bearer ${session.accessToken}` }; traceHeaders(headers)
      await requestJson<NodeState[]>(`${teams.url}/api/nodes`, { headers })
      boundRecords = await publishedOperation(join(dirname(teams.dataFile), 'logs/control-operations'), { traceId: headers.traceparent.split('-')[1], name: 'control.http.request', componentId: 'teams-server' })
    })
  } finally {
    await daemon?.close()
    await source.close()
    await teams.close()
    await rm(root, { recursive: true, force: true })
  }
  })
})
