// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installPlanPlugins } from '../../../../../framework/client/installation/src/install-plan-plugins.js'
import { releaseInstallArtifact } from '../../../../../framework/client/installation/src/install-plan.js'
import { readDeploymentPageRecords } from './deployment-record-query.js'
import type { StoredDeploymentPreview } from '../../../../applications/deployment/contracts/deployment-records.js'
import type { StoredDeploymentExecution } from '../../../../applications/deployment/contracts/deployment-records.js'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeploymentApplication } from '../../../../../console/tests/support/deployment-application.js'
import { RemoteBusinessHost } from './remote-business-host.js'
import { createBusinessHost } from '../../../../../framework/service/business-host/src/runtime/server.js'
import { testPgOptions } from '../../../../../engineering/testing/service-pg.js'
import type { ComponentState } from '../../../../../framework/shared/component-contracts/component-state.js'
import { isDeepStrictEqual } from 'node:util'
import { waitFor as waitForCondition } from '../../../../../engineering/testing/async.js'
import type { NodeState, NodeRegistration } from '../../../../devices/contracts/device.js'
import type { ReleaseManifest } from '../../../../../engineering/release/contracts/releases.js'
import type { Session } from '../../../../../business/foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { requestJson } from '../../../../../framework/shared/http/http.js'
import { sha256 } from '../../../../../engineering/release/src/releases.js'
import { createArtifactArchive } from '../../../../../engineering/tests/support/release/artifact-archive.js'
import { installedManagedCore } from './installed-managed-core.js'
import { controlFlow } from './control-flow.js'
import type { Assertions, Flow } from '../../../../../engineering/testing/flow-test.js'
import { TestResourceStack } from '../../../../../engineering/testing/test-resources.js'

export type DeploymentSnapshot = { previews: StoredDeploymentPreview[]; executions: StoredDeploymentExecution[] }

export async function coordinatedFixture(flow: Flow, options: {
  heartbeatMs?: number
  offlineAfterMs?: number
  beforeArtifactRead?: (release: ReleaseManifest) => Promise<void>
  createControl?: typeof createDeploymentApplication
  createService?: typeof createBusinessHost
} = {}) {
  const { heartbeatMs = 20, offlineAfterMs = 35_000, beforeArtifactRead, createControl = createDeploymentApplication, createService = createBusinessHost } = options
  const resources = new TestResourceStack()
  try {
    const root = resources.defer('fixture directory', await mkdtemp(join(tmpdir(), 'icode-coordinated-owner-')), root => rm(root, { recursive: true, force: true }))
    const archiveRoot = join(root, 'archive'), releaseRoot = join(root, 'releases')
    const archive = resources.use('artifact archive', await createArtifactArchive(archiveRoot))
    const published = new Map<string, ReleaseManifest>()
    let service: Awaited<ReturnType<typeof createBusinessHost>> | undefined
    resources.defer('Service', undefined, () => service?.close())
    let remote: RemoteBusinessHost | undefined
    const currentRemote = () => {
      if (!remote) throw new Error('coordinated fixture Service has not started')
      return remote
    }
    const controlRecords: TelemetryRecord[] = []
    const controlOptions = { environmentPlugins: { defaults: [], disabled: [], config: {} }, port: 0, dataFile: join(root, 'control.json'), releaseDir: releaseRoot, businessToken: 'management', baselineComponents: [], deploymentPrepareTimeoutMs: 0, offlineAfterMs, observationEnabled: true,
      recordTelemetry: (record: TelemetryRecord) => controlRecords.push(record), ...archive.options,
      ...(beforeArtifactRead ? { localReleaseSource: {
        catalog: async () => {
          const releases: Record<string, Record<string, ReleaseManifest>> = {}
          for (const release of published.values()) (releases[release.componentId] ??= {})[release.version] = release
          return { schemaVersion: 2 as const, revision: sha256(Buffer.from(JSON.stringify([...published.keys()].sort()))),
            releases, platform: {}, bootstrap: {}, features: {}, combinations: {} }
        },
        artifact: async (digest: string) => {
          const release = published.get(digest)
          if (!release) throw new Error(`unpublished test artifact: ${digest}`)
          await beforeArtifactRead(release)
          return readFile(join(archiveRoot, digest))
        },
      } } : {}) }
    const adapter = () => new Proxy(RemoteBusinessHost.prototype, { get(target, key) {
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? (...args: unknown[]) => {
        if (key === 'close' && !remote) return Promise.resolve()
        const active = currentRemote()
        return Reflect.apply(Reflect.get(active, key), active, args)
      } : value
    } })
    let control = await createControl({ ...controlOptions, businessRuntime: adapter() })
    let openControl: typeof control | undefined = control
    controlOptions.port = Number(new URL(control.url).port)
    resources.defer('Control', undefined, () => openControl?.close())
    const activeService = await createService({ dataDir: join(root, 'service'), token: 'management', callToken: 'business', controlUrl: control.url, pg: testPgOptions() })
    service = activeService
    remote = new RemoteBusinessHost(activeService.url, 'management')
    const post = <T>(path: string, body: unknown, credential: string) => requestJson<T>(control.url + path, { method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const session = await post<Session>('/api/admin/bootstrap', { username: 'owner', password: 'owner-password' }, '')
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'isolated-client', platform: process.platform }, session.accessToken)
    const coreRecords: TelemetryRecord[] = []
    const coreOptions = { credential: 'local', controlUrl: control.url, businessUrl: activeService.url, nodeId: node.nodeId, nodeCredential: node.credential, dataDir: join(root, 'core'), heartbeatMs, telemetryFlushMs: 20, recordTelemetry: (record: TelemetryRecord) => coreRecords.push(record) }
    let core = await installedManagedCore(releaseRoot, coreOptions)
    resources.defer('Core', undefined, () => core.close())
    const get = <T>(path: string, signal?: AbortSignal) => requestJson<T>(control.url + path, { signal, headers: { authorization: `Bearer ${session.accessToken}` } })
    const clientComponents = async (signal?: AbortSignal) => (await requestJson<{ components: ComponentState[] }>(`http://127.0.0.1:${core.port}/api/components`, { signal, headers: { authorization: 'Bearer local' } })).components
    const inventory = (components: ComponentState[]) => components.map(({ id, installation, dependencies }) => ({ id, installation, dependencies }))
      .sort((a, b) => a.id.localeCompare(b.id))
    const waitForClientInventory = async (releases: ReleaseManifest[] = []) => {
      const signal = AbortSignal.timeout(10_000)
      const local = await waitForCondition(() => clientComponents(signal), components =>
        components.some(item => item.id === 'client-core' && item.installation && item.health === 'healthy')
        && releases.every(release => components.some(item => item.id === release.componentId
          && item.installation?.artifactSha256 === release.sha256 && item.health === 'healthy')),
        'installed client baseline did not become business ready', 10_000)
      const expected = inventory(local)
      await waitForCondition(async () => (await get<NodeState[]>('/api/nodes', signal)).find(item => item.id === node.nodeId),
        reported => Boolean(reported && isDeepStrictEqual(inventory(reported.components), expected)),
        'Control did not receive the client installation inventory', 10_000)
    }
    await waitForClientInventory()
    const installClientBaseline = async (releases: ReleaseManifest[]) => {
      await core.close()
      const downloads = join(root, 'baseline-downloads')
      await mkdir(downloads, { recursive: true })
      const artifacts = []
      for (const release of releases) {
        const bytes = await readFile(join(releaseRoot, release.componentId, release.version, release.artifact))
        await writeFile(join(downloads, release.sha256), bytes)
        artifacts.push(releaseInstallArtifact({ ...release, type: 'feature', size: bytes.length, artifact: `http://127.0.0.1/fixture/${release.sha256}` }))
      }
      await installPlanPlugins({ dataDir: coreOptions.dataDir, downloads, businessUrl: activeService.url, nodeId: node.nodeId, pending: false,
        plan: { schemaVersion: 2, planId: 'c'.repeat(64), environment: 'test', platform: 'linux-x64', version: '1.0.0',
          artifacts } })
      core = await installedManagedCore(releaseRoot, coreOptions)
      await waitForClientInventory(releases)
    }
    const http = controlFlow(flow, () => control)
    const publish = async (componentId: string, version: string, role: 'client' | 'server', options: { fail?: boolean; cleanupFailure?: boolean; corruptArchiveOnCleanup?: true; dependencies?: ReleaseManifest['dependencies']; businessScope?: false | { name: string; owner: string; id?: string } } = {}) => {
      if (options.corruptArchiveOnCleanup && (role !== 'server' || !options.cleanupFailure)) throw new Error('archive corruption requires the old Service cleanup failure')
      const code = `export const version = ${JSON.stringify(version)}; export default ctx => {
        process.getBuiltinModule('fs').appendFileSync(${JSON.stringify(join(root, 'starts'))}, ${JSON.stringify(`${componentId}@${version}\n`)});
        const timer = setInterval(() => {}, 1000);
        ctx.effect(() => () => {
          clearInterval(timer);
          const fs = process.getBuiltinModule('fs');
          fs.appendFileSync(${JSON.stringify(join(root, 'disposals'))}, ${JSON.stringify(`${componentId}@${version}\n`)});
          ${options.cleanupFailure ? `const marker = ${JSON.stringify(join(root, 'fail-cleanup-' + componentId))}; if (fs.existsSync(marker)) {
            fs.unlinkSync(marker);
            ${options.corruptArchiveOnCleanup ? `const active = JSON.parse(fs.readFileSync(${JSON.stringify(join(root, 'service', 'server-components', 'active.json'))}, 'utf8')).find(item => item.componentId === ${JSON.stringify(componentId)});
            if (!active || active.version === version || active.operation?.installation?.version !== active.version) throw new Error('baseline corruption requires a committed replacement');
            fs.writeFileSync(${JSON.stringify(join(root, 'service', 'server-components', componentId, version, '.host', 'artifact.json'))}, 'corrupt archive');` : ''}
            throw new Error('owner cleanup failed');
          }` : ''}
        });
        ctx.provide(${JSON.stringify(componentId)}, { version, health() { ${options.fail ? "throw new Error('owner upgrade failed')" : ''} },
          async call() { return ctx.observe.run('owner.work', { componentId: ${JSON.stringify(componentId)}, version, 'release.id': ${JSON.stringify(options.businessScope === false ? componentId : options.businessScope?.id ?? 'owner-scope')} + '@' + version, 'component.role': ${JSON.stringify(role)} }, async operation => {
            operation.event('validation.evaluated', { verdict: 'pass' }); operation.result({ outcome: 'completed' }); return version;
          }); }
        });
      }`
      const metadata = { pluginScope: { layer: 'business', id: options.businessScope && options.businessScope.id || 'owner-scope' }, dependencies: options.dependencies }
      const bytes = Buffer.from(JSON.stringify(role === 'client' ? { manifest: { ...metadata, id: componentId, version, hostApi: '2', business: 'business.mjs', contract: 'contract.json' }, files: { 'business.mjs': code, 'contract.json': '{}' } }
        : { ...metadata, componentId, version, hostApi: 'server-v1', featureId: 'owner-scope', entry: 'business.mjs', contract: 'contract.json', files: { 'business.mjs': code, 'contract.json': '{}' } }))
      const release: ReleaseManifest = { componentId, version, hostApi: role === 'client' ? '2' : 'server-v1', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'Ordinary Owner', ...(options.businessScope === false ? {} : { businessScope: { id: options.businessScope?.id ?? 'owner-scope', name: options.businessScope?.name ?? 'Owner Scope', owner: options.businessScope?.owner ?? 'Ordinary Owner', role } }), ...(options.dependencies ? { dependencies: options.dependencies } : {}) }
      const directory = join(root, 'releases', componentId, version)
      await mkdir(directory, { recursive: true })
      await writeFile(join(directory, 'artifact.json'), bytes)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(release))
      if (beforeArtifactRead) {
        published.set(release.sha256, release)
        await writeFile(join(archiveRoot, release.sha256), bytes)
      }
      return release
    }
    const init = (body: unknown, credential = session.accessToken) => ({ method: 'POST', headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const preview = (refs: Array<[string, string]>, client = true) => post<StoredDeploymentPreview>('/api/deployments/preview', { targets: refs.map(([componentId, version]) => ({ componentId, version })), nodeIds: client ? [node.nodeId] : [] }, session.accessToken)
    const start = (plan: StoredDeploymentPreview) => post<StoredDeploymentPreview>(`/api/deployments/${plan.id}/start`, {}, session.accessToken)
    const change = async (refs: Array<[string, string]>, client = true) => { const plan = await preview(refs, client); await start(plan); return plan }
    const waitFor = async (id: string, predicate: (execution: StoredDeploymentExecution) => boolean) => {
      const deadline = Date.now() + 10000
      for (;;) {
        const execution = (await get<{ execution: StoredDeploymentExecution | null }>(`/api/deployments/${id}/record`)).execution
        if (execution && predicate(execution)) return execution
        if (Date.now() >= deadline) throw new Error(JSON.stringify(execution))
        await new Promise(resolve => setTimeout(resolve, 20))
      }
    }
    const complete = (id: string) => waitFor(id, execution => execution.hosts.every(host => host.phase === 'completed'))
    const inspect = (check: (assert: Assertions, value: DeploymentSnapshot) => void | Promise<void>) => http.request('/api/deployments', { headers: { authorization: `Bearer ${session.accessToken}` } }, { status: 200, event: 'control.deployment.snapshot' }, async (assert, response) => { const value = await readDeploymentPageRecords(await response.json(), id => get(`/api/deployments/${id}/record`)); await check(assert, value); return value })
    return { root, controlRecords, get control() { return control }, service: activeService, get core() { return core }, installClientBaseline, get remote() { return currentRemote() }, node, session, http, init, post, get, publish, preview, start, change, waitFor, complete, inspect, clientComponents,
      async restartControl(beforeStart?: () => Promise<void>, acceptCloseError?: (error: unknown) => boolean) {
        const previous = openControl
        openControl = undefined
        try { await previous?.close() }
        catch (error) { if (!acceptCloseError?.(error)) throw error }
        await beforeStart?.()
        remote = new RemoteBusinessHost(activeService.url, 'management')
        control = await createControl({ ...controlOptions, businessRuntime: adapter() })
        openControl = control
      },
      close: () => resources.close(),
      closeAfter: (error: unknown) => resources.closeAfter(error),
    }
  } catch (error) { return resources.closeAfter(error) }
}
