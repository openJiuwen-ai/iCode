// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { flowTest, type Assertions } from '../../../../engineering/testing/flow-test.js'
import { testPgOptions, resetPluginStores } from '../../../../engineering/testing/service-pg.js'
import { checkpoint } from '../../../../engineering/testing/flow-test.js'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { createBusinessHost } from '../../../../framework/service/business-host/src/runtime/server.js'
import { packAgentAdapterIcode } from '../../../domain/agent-adapter-icode/pack.js'
import { packChrysReleaseCatalog } from '../../../domain/agent-adapter-icode/src/service/pack.js'
import { packAccountAccess } from '../../../foundation/account-access/src/client/pack.js'
import { packAccountService } from '../../../foundation/account-access/src/service/pack.js'
import { chrysPlatform, probeChrysVersion } from '../../../domain/agent-adapter-icode/src/client/runtime.js'
import type { BundleArtifact } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { ReleaseManifest } from '../../../../engineering/release/contracts/releases.js'
import declaredVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import type { Session } from '../../../foundation/account-access/contracts/session.js'
import type { TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import { sha256 } from '../../../../engineering/release/src/releases.js'
import { createChrysArchiveWorker } from '../../../../engineering/release/archive/chrys-archive-worker.js'
import { mapChrysArchiveTransport } from '../../support/chrys-archive-transport.js'

const execute = promisify(execFile)
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex')
const platforms = ['linux-aarch64', 'linux-x86_64', 'macos-aarch64', 'macos-x86_64', 'windows-aarch64', 'windows-x86_64'] as const

async function fakeChrys(path: string, version: string) {
  const pyappSuffix = process.platform === 'darwin' ? 'Library/Application Support/pyapp/chrys/runtime' : '.local/share/pyapp/chrys/runtime'
  await writeFile(path, `#!/bin/sh
if [ "$1" = "--version" ]; then echo ${version}; exit 0; fi
if [ "$1" = "self" ] && [ "$2" = "python" ]; then
  case "$4" in
    *resolve_session_root_dir*) printf '{"version":"${version}","python":"%s/python","prefix":"%s/${pyappSuffix}","config":"%s/.chrys","sessionRoot":"%s/.chrys"}\n' "$HOME" "$HOME" "$HOME" "$HOME" ;;
    *) echo ${version} ;;
  esac
  exit 0
fi
if [ "$1" = "--help" ]; then
  # The installer extracts its runtime on first launch; the installed launcher's startup
  # check also runs --help and must not be counted as another restore.
  if [ "$0" != "$ICODE_CHRYS_BINARY" ]; then printf 'restore\n' >> "$CHRYS_RESTORE_LOG"; fi
  exit 0
fi
exit 2
`)
  await chmod(path, 0o755)
}

async function releaseServer(root: string, version: string): Promise<{ server: Server; url: string }> {
  const packageRoot = join(root, 'package')
  await mkdir(packageRoot)
  await fakeChrys(join(packageRoot, 'chrys'), version)
  const assets = new Map<string, Buffer>()
  for (const platform of platforms) {
    const suffix = platform.startsWith('windows') ? '.zip' : '.tar.gz'
    const name = `chrys-${platform}-v${version}-offline${suffix}`
    if (platform === chrysPlatform()) {
      await execute('tar', ['-czf', join(root, name), '-C', packageRoot, 'chrys'])
      assets.set(name, await readFile(join(root, name)))
    } else assets.set(name, Buffer.from(`unused-${platform}`))
  }
  assets.set('SHA256SUMS.txt', Buffer.from([...assets].map(([name, bytes]) => `${digest(bytes)}  ${name}`).join('\n') + '\n'))
  const server = createServer((request, response) => {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const archiveName = request.url && new URL(request.url, origin).pathname.match(/^\/releases\/[^/]+\/([^/]+)$/)?.[1]
    const archiveBytes = archiveName && assets.get(archiveName)
    if (archiveBytes) { response.setHeader('content-length', archiveBytes.length); return response.end(archiveBytes) }
    if (request.headers.authorization !== 'Bearer integration-token') { response.writeHead(401); return response.end() }
    if (request.url === '/releases') {
      response.setHeader('content-type', 'application/json')
      return response.end(JSON.stringify([{
        id: 20000, name: `iCode v${version}`, body: 'Release notes', html_url: `https://github.com/openJiuwen-ai/iCode/releases/tag/v${version}`,
        updated_at: '2026-09-04T00:00:00Z', tag_name: `v${version}`, draft: false, prerelease: false, published_at: '2026-09-03T00:00:00Z',
        assets: [...assets].map(([name, bytes]) => ({ name, size: bytes.length, url: `${origin}/assets/${name}` })),
      }]))
    }
    const name = request.url?.match(/^\/assets\/(.+)$/)?.[1]
    const bytes = name && assets.get(name)
    if (!bytes) { response.writeHead(404); return response.end() }
    response.setHeader('content-length', bytes.length)
    response.end(bytes)
  })
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last: T | undefined
  while (Date.now() < deadline) {
    last = await read()
    if (accept(last)) return last
    await new Promise(resolve => setTimeout(resolve, 1_000))
  }
  throw new Error(`condition timed out: ${JSON.stringify(last)}`)
}

flowTest('user-triggered iCode upgrade crosses real client, Control and service plugins with Trace evidence', { category: 'business', skip: process.platform === 'win32', timeout: 120_000 }, async flow => {
  let traces: TelemetryRecord[] = []
  let startedId: string | undefined
  let repairedId: string | undefined
  const upgrade = flow.operation({ name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', read: () => traces,
    operationId: () => traces.find(record => record.kind === 'span' && record.name === 'chrys.runtime.upgrade' && record.attributes?.['operation.id'] === startedId)?.operationId,
    checkpoints: { completed: { event: 'operation.completed', attributes: { name: 'chrys.runtime.upgrade' } } } })
  const repair = flow.operation({ name: 'chrys.runtime.upgrade', componentId: 'agent-adapter-icode', terminal: 'ok', read: () => traces,
    operationId: () => traces.find(record => record.kind === 'span' && record.name === 'chrys.runtime.upgrade' && record.attributes?.['operation.id'] === repairedId)?.operationId,
    checkpoints: { completed: { event: 'operation.completed', attributes: { name: 'chrys.runtime.upgrade' } } } })
  await upgrade.checkpoint('completed', async (checkpoint: Assertions) => {
  const root = await mkdtemp(join(tmpdir(), 'icode-chrys-flow-'))
  const target = join(root, 'home', '.local', 'bin', 'icode')
  await mkdir(join(root, 'home', '.local', 'bin'), { recursive: true })
  await fakeChrys(target, '1.0.0')
  const locks = join(root, 'home', '.chrys', 'sessions', '.locks')
  const ownerPath = join(locks, '3320093d497a.active.json')
  await mkdir(locks, { recursive: true })
  await writeFile(ownerPath, JSON.stringify({ session_id: '3320093d-497a-4000-8000-000000000001', pid: process.pid, started_at: new Date().toISOString() }))
  await writeFile(join(root, 'home', '.chrys', 'settings.yaml'), 'model: original\n')
  await writeFile(join(root, 'home', '.chrys', '.env'), 'MODEL_KEY=preserved\n')
  await writeFile(join(root, 'home', '.chrys', 'sessions', 'session.json'), '{"session":"original"}')
  const github = await releaseServer(root, '2.0.0')
  const tokenFile = join(root, 'github-token')
  await writeFile(tokenFile, 'integration-token')
  const environment = Object.fromEntries(['HOME', 'PATH', 'CHRYS_RESTORE_LOG', 'ICODE_CHRYS_SYNC_INTERVAL_MS', 'ICODE_CHRYS_ARCHIVE_SYNC_ENABLED', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE', 'ICODE_CHRYS_BINARY', 'ICODE_DATA_DIR'].map(key => [key, process.env[key]]))
  const signingKeyFile = join(root, 'signing-key')
  const serviceTokenFile = join(root, 'service-token')
  await Promise.all([writeFile(signingKeyFile, 'a'.repeat(43)), writeFile(serviceTokenFile, 'service-token')])
  const archiveRoot = join(root, 'archive')
  await writeFile(join(root, '.publish.lock'), '')
  const worker = createChrysArchiveWorker({ teamsReleaseRoot: join(root, 'teams-releases'), root: archiveRoot, githubTokenFile: tokenFile, serviceTokenFile, retention: 2, releasesUrl: `${github.url}/releases` })
  await new Promise<void>((resolve, reject) => worker.listen(0, '127.0.0.1', resolve).once('error', reject))
  const workerOrigin = `http://127.0.0.1:${(worker.address() as { port: number }).port}`
  const archive = createServer(async (request, response) => {
    if (request.url?.startsWith('/internal/chrys-archive/')) {
      const upstream = await fetch(workerOrigin + request.url, { method: request.method, headers: { authorization: request.headers.authorization ?? '' } })
      response.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' }).end(Buffer.from(await upstream.arrayBuffer()))
      return
    }
    const match = request.url && new URL(request.url, 'http://localhost').pathname.match(/^\/releases\/([^/]+)\/([^/]+)$/)
    if (!match) { response.writeHead(404).end(); return }
    try { response.end(await readFile(join(archiveRoot, match[1], match[2]))) } catch { response.writeHead(404).end() }
  })
  await new Promise<void>((resolve, reject) => archive.listen(0, '127.0.0.1', resolve).once('error', reject))
  const transport = await mapChrysArchiveTransport(`http://127.0.0.1:${(archive.address() as { port: number }).port}`)
  const archiveOrigin = transport.origin
  Object.assign(process.env, {
    ICODE_CHRYS_SYNC_INTERVAL_MS: '3600000', ICODE_CHRYS_ARCHIVE_SYNC_ENABLED: 'true',
    ICODE_CHRYS_ARCHIVE_ORIGIN: archiveOrigin, ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE: signingKeyFile, ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE: serviceTokenFile,
    HOME: join(root, 'home'), PATH: '/usr/bin:/bin', CHRYS_RESTORE_LOG: join(root, 'restore.log'), ICODE_CHRYS_BINARY: target, ICODE_DATA_DIR: join(root, 'client-data'),
  })
  let business: Awaited<ReturnType<typeof createBusinessHost>> | undefined
  let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  try {
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), businessToken: 'business-token' })
    const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${control!.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body) })
    const session = await post<Session>('/api/admin/bootstrap', { username: 'chrys-flow-owner', password: 'correct-horse-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'chrys-flow-node', platform: process.platform }, session.accessToken)

     await resetPluginStores()
    business = await createBusinessHost({ dataDir: join(root, 'business'), token: 'business-token', callToken: 'business-call-token', authorizerComponentId: 'account-access-server', pg: testPgOptions(), controlUrl: control.url })
    const controlPort = Number(new URL(control.url).port)
    await control.close()
    control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, port: controlPort, dataFile: join(root, 'control.json'), businessUrl: business.url, businessToken: 'business-token' })
    const applyServer = async (componentId: string, artifactFile: string) => {
      const bytes = await readFile(artifactFile)
      const parsed = JSON.parse(bytes.toString()) as { version: string; hostApi: string }
      const release: ReleaseManifest = { componentId, version: parsed.version, type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'integration', hostApi: parsed.hostApi }
      const response = await fetch(`${business!.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer business-token', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
      checkpoint.equal(response.status, 200, await response.text())
    }
    const accountServer = join(root, 'account-server.json')
    await packAccountService(declaredVersions.components['account-access-server'], accountServer)
    await applyServer('account-access-server', accountServer)
    const serverArtifact = join(root, 'server-artifact.json')
    await packChrysReleaseCatalog(declaredVersions.components['chrys-release-catalog-server'], serverArtifact)
    await applyServer('chrys-release-catalog-server', serverArtifact)
    const catalog = await eventually(
      () => fetch(`${business!.url}/components/chrys-release-catalog-server/call`, { method: 'POST', headers: { authorization: 'Bearer business-call-token', 'content-type': 'application/json' }, body: JSON.stringify({ input: { action: 'catalog' } }) }).then(response => response.json()) as Promise<{ archiveOrigin:string; releases: unknown[] }>,
      value => value.releases?.length === 1,
    )
    const artifactUrl = new URL((catalog.releases[0] as { artifacts: Array<{ url: string }> }).artifacts.find(artifact => artifact.url.includes(`chrys-${chrysPlatform()}`))!.url)
    checkpoint.equal(artifactUrl.origin, archiveOrigin)
    checkpoint.equal(catalog.archiveOrigin, archiveOrigin)
    const expires = artifactUrl.searchParams.get('expires')!
    checkpoint.equal(artifactUrl.searchParams.get('md5'), createHash('md5').update(`${expires}${artifactUrl.pathname}${'a'.repeat(43)}`).digest('base64url'))

    const accountArtifactFile = join(root, 'account-client.json')
    const accountArtifact = await packAccountAccess(declaredVersions.components['account-access'], accountArtifactFile)
    const clientArtifactFile = join(root, 'client-artifact.json')
    const clientArtifact = await packAgentAdapterIcode(declaredVersions.components['agent-adapter-icode'], clientArtifactFile) as BundleArtifact
    const materialize = async (name: string, artifact: BundleArtifact) => {
      const manifest = { ...artifact.manifest, sourceKind: artifact.manifest.sourceKind ?? ('teams' as const) }
      const directory = join(root, name)
      await mkdir(directory)
      await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
      await Promise.all(Object.entries(artifact.files).map(([file, source]) => writeFile(join(directory, file), source)))
      return { manifest, artifactPath: directory }
    }
    const accountBundle = await materialize('account-client', accountArtifact)
    const chrysBundle = await materialize('chrys-client', clientArtifact)
    await installClientPlatformFixture(join(root,'client-data'), {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
    core = await startCore({ port: 0, credential: 'local-secret', controlUrl: control.url, nodeId: node.nodeId, nodeCredential: node.credential,
      businessUrl: business.url, dataDir: join(root, 'client-data'), heartbeatMs: 25, telemetryFlushMs: 10, initialBundles: [accountBundle, chrysBundle] })
    const auth = { authorization: 'Bearer local-secret', 'content-type': 'application/json' }
    const account = await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'register', username: 'chrys-user', password: 'correct-horse-password' }) })
    checkpoint.equal(account.status, 200, await account.text())
    const call = <T>(input: unknown) => requestJson<{ result: T }>(`http://127.0.0.1:${core!.port}/api/bundles/agent-adapter-icode/call`, { method: 'POST', headers: auth, body: JSON.stringify(input) }).then(value => value.result)
    const adopted = await call<{ status: { installed: boolean; version?: string; discovery: { selected?: string; installations: Array<{ entry: string; paths: Record<string, { path?: string }> }> } } }>({ action: 'status' })
    checkpoint.equal(adopted.status.installed, true)
    checkpoint.equal(adopted.status.version, '1.0.0')
    checkpoint.equal(adopted.status.discovery.selected, target)
    checkpoint.equal(adopted.status.discovery.installations[0].paths.sessions.path, join(root, 'home', '.chrys', 'sessions'))
    await checkpoint.rejects(readFile(join(root, 'restore.log')), { code: 'ENOENT' })
    const clientCatalog=await call<{archiveOrigin:string;releases:unknown[]}>({action:'catalog'})
    checkpoint.equal(clientCatalog.releases.length,1)
    checkpoint.equal(clientCatalog.archiveOrigin,archiveOrigin,'the client preserves the Service-authorized origin through the account channel')
    const maintenanceResult = await call<{ maintenance?: { state: string; checkedAt?: string; error?: string } }>({ action: 'chrys.maintenance', scheduleId: 'chrys-maintenance' })
    checkpoint.equal(maintenanceResult.maintenance?.state, 'idle', JSON.stringify(maintenanceResult.maintenance))
    checkpoint.ok(Boolean(maintenanceResult.maintenance?.checkedAt), 'chrys.maintenance populates checkedAt')
    const checked = await call<{ status: { version?: string; operation?: unknown } }>({ action: 'check-update', expectedEntry: target })
    checkpoint.equal(checked.status.version, '1.0.0', 'check-update must not install the available newer release')
    checkpoint.equal(checked.status.operation, undefined)
    await checkpoint.rejects(readFile(join(root, 'restore.log')), { code: 'ENOENT' })
    const inspected = await call<{ installation: { entry: string } }>({ action: 'inspect', entry: target })
    checkpoint.equal(inspected.installation.entry, target)
    await checkpoint.rejects(call({ action: 'upgrade', version: '2.0.0', expectedEntry: join(root, 'wrong-instance') }), /instance changed/)
    const started = await call<{ operation: { id: string; installationEntry?: string } }>({ action: 'upgrade', version: '2.0.0', expectedEntry: target })
    checkpoint.equal(started.operation.installationEntry, target)
    startedId = started.operation.id
    const waiting = await eventually(
      () => call<{ operation: { step: string; idleWait?: { blockers: Array<{ pid: number }> } } }>({ action: 'operation', operationId: started.operation.id }),
      value => value.operation.step === 'wait' && Boolean(value.operation.idleWait?.blockers.length),
    )
    checkpoint.equal(waiting.operation.idleWait?.blockers[0].pid, process.pid)
    checkpoint.equal((await probeChrysVersion(target, root, { timeoutMs: 2000 })).output.trim(), '1.0.0', 'An active session prevents replacement')
    await rm(ownerPath)
    const operation = await eventually(
      () => call<{ operation: { result: string; actualVersion?: string } }>({ action: 'operation', operationId: started.operation.id }),
      value => ['completed', 'rolled-back', 'failed'].includes(value.operation.result),
      30_000,
    )
    checkpoint.equal(operation.operation.result, 'completed', JSON.stringify(operation))
    checkpoint.equal(operation.operation.actualVersion, '2.0.0')
    checkpoint.equal((await probeChrysVersion(target, root, { timeoutMs: 2000 })).output.trim(), '2.0.0')
    traces = await eventually(
      () => requestJson<TelemetryRecord[]>(`${control!.url}/api/telemetry?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } }),
      records => {
        const span = records.find(record => record.kind === 'span' && record.name === 'chrys.runtime.upgrade' && record.status === 'ok' && record.attributes?.['operation.id'] === startedId)
        return Boolean(span && ['operation.started', 'operation.completed'].every(name => records.some(record => record.kind === 'event'
          && record.name === name && record.parentSpanId === span.spanId && record.operationId === span.operationId)))
      },
    )
    checkpoint.ok(traces.some(record => record.name === 'chrys.runtime.upgrade' && record.attributes?.['result.outcome'] === 'completed'))
    await repair.checkpoint('completed', async (assert: Assertions) => {
      const requested = await call<{ operation: { id: string } }>({ action: 'repair' })
      repairedId = requested.operation.id
      const finished = await eventually(() => call<{ operation: { result: string; actualVersion?: string; artifact?: { sha256: string } } }>({ action: 'operation', operationId: repairedId }),
        value => ['completed', 'rolled-back', 'failed'].includes(value.operation.result), 30_000)
      assert.equal(finished.operation.result, 'completed', JSON.stringify(finished))
      assert.equal(finished.operation.actualVersion, '2.0.0')
      assert.ok(finished.operation.artifact?.sha256, 'repair must record its verified package')
      assert.equal((await readFile(join(root, 'restore.log'), 'utf8')).trim().split('\n').length, 2, 'same-version repair must run PyApp restore again')
      assert.equal(await readFile(join(root, 'home', '.chrys', 'settings.yaml'), 'utf8'), 'model: original\n')
      assert.equal(await readFile(join(root, 'home', '.chrys', '.env'), 'utf8'), 'MODEL_KEY=preserved\n')
      assert.equal(await readFile(join(root, 'home', '.chrys', 'sessions', 'session.json'), 'utf8'), '{"session":"original"}')
      traces = await eventually(() => requestJson<TelemetryRecord[]>(`${control!.url}/api/telemetry?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } }),
        records => records.some(record => record.kind === 'span' && record.name === 'chrys.runtime.upgrade' && record.attributes?.['operation.id'] === repairedId && record.status === 'ok'))
    })
    await eventually(
      () => requestJson<TelemetryRecord[]>(`${control!.url}/api/telemetry?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } }),
      records => records.some(validation => validation.name === 'validation.evaluated' && records.some(record => record.operationId === validation.operationId
        && record.attributes?.['release.id'] === `agent-adapter-icode@${declaredVersions.components['agent-adapter-icode']}` && record.attributes?.['component.role'] === 'client')),
    )
  } finally {
    await core?.close()
    await business?.close()
    await control?.close()
    await new Promise<void>(resolve => archive.close(() => resolve()))
    await new Promise<void>(resolve => worker.close(() => resolve()))
    await new Promise<void>(resolve => github.server.close(() => resolve()))
    transport.close()
    for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
    await rm(root, { recursive: true, force: true })
  }
  })
})

flowTest('user-triggered iCode upgrade works end-to-end against an intranet static catalog.json without Archive Worker', { category: 'business', skip: process.platform === 'win32', timeout: 120_000 }, async flow => {
  let traces: TelemetryRecord[] = []
  let startedId: string | undefined
  const upgrade = flow.operation({
    name: 'chrys.runtime.upgrade',
    componentId: 'agent-adapter-icode',
    terminal: 'ok',
    read: () => traces,
    operationId: () => traces.find(record => record.kind === 'span' && record.name === 'chrys.runtime.upgrade' && record.attributes?.['operation.id'] === startedId)?.operationId,
    checkpoints: { completed: { event: 'operation.completed', attributes: { name: 'chrys.runtime.upgrade' } } },
  })
  await upgrade.checkpoint('completed', async (checkpoint: Assertions) => {
    const root = await mkdtemp(join(tmpdir(), 'icode-static-intranet-flow-'))
    const target = join(root, 'home', '.local', 'bin', 'icode')
    await mkdir(join(root, 'home', '.local', 'bin'), { recursive: true })
    await fakeChrys(target, '1.0.0')
    await mkdir(join(root, 'home', '.chrys', 'sessions'), { recursive: true })
    await writeFile(join(root, 'home', '.chrys', 'settings.yaml'), 'model: intranet\n')

    const prefix = '/icode/releases'
    const intranetRoot = join(root, 'intranet-releases')
    const versionDir = join(intranetRoot, '2.0.0')
    const packageRoot = join(root, 'package-v2')
    await Promise.all([mkdir(versionDir, { recursive: true }), mkdir(packageRoot, { recursive: true })])
    await fakeChrys(join(packageRoot, 'icode'), '2.0.0')
    const shaLines: string[] = []
    const artifacts: Array<{ id: string; platform: string; fileName: string; sha256: string; size: number; url: string }> = []
    for (const platform of platforms) {
      const suffix = platform.startsWith('windows') ? '.zip' : '.tar.gz'
      const fileName = `icode-${platform}-v2.0.0-offline${suffix}`
      const filePath = join(versionDir, fileName)
      if (platform === chrysPlatform()) {
        await execute('tar', ['-czf', filePath, '-C', packageRoot, 'icode'])
      } else {
        await writeFile(filePath, Buffer.from(`unused-${platform}`))
      }
      const bytes = await readFile(filePath)
      const hash = digest(bytes)
      shaLines.push(`${hash}  ${fileName}`)
      artifacts.push({ id: `2.0.0:${platform}`, platform, fileName, sha256: hash, size: bytes.length, url: `2.0.0/${fileName}` })
    }
    await writeFile(join(intranetRoot, 'latest.txt'), '2.0.0\n')
    await writeFile(join(versionDir, 'SHA256SUMS.txt'), `${shaLines.join('\n')}\n`)
    await writeFile(join(intranetRoot, 'catalog.json'), JSON.stringify({
      releases: [{ version: '2.0.0', publishedAt: '2026-12-02T00:00:00Z', artifacts }],
    }, null, 2))

    const intranetServer = createServer(async (request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname
      if (!pathname.startsWith(`${prefix}/`)) { response.writeHead(404).end(); return }
      const relativePath = pathname.slice(prefix.length + 1)
      try {
        const bytes = await readFile(join(intranetRoot, relativePath))
        const contentType = relativePath.endsWith('.json') ? 'application/json' : 'application/octet-stream'
        response.writeHead(200, { 'content-type': contentType, 'content-length': bytes.length, ...(relativePath === 'catalog.json' ? { 'cache-control': 'no-cache' } : {}) }).end(bytes)
      } catch {
        response.writeHead(404).end()
      }
    })
    await new Promise<void>((resolve, reject) => intranetServer.listen(0, '127.0.0.1', resolve).once('error', reject))
    const intranetOrigin = `http://127.0.0.1:${(intranetServer.address() as { port: number }).port}`
    const envKeys = ['HOME', 'PATH', 'CHRYS_RESTORE_LOG', 'ICODE_CHRYS_CATALOG_URL', 'ICODE_CHRYS_SYNC_INTERVAL_MS', 'ICODE_CHRYS_ARCHIVE_SYNC_ENABLED', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE', 'ICODE_CHRYS_BINARY', 'ICODE_DATA_DIR'] as const
    const environment = Object.fromEntries(envKeys.map(key => [key, process.env[key]]))
    for (const key of ['ICODE_CHRYS_SYNC_INTERVAL_MS', 'ICODE_CHRYS_ARCHIVE_SYNC_ENABLED', 'ICODE_CHRYS_ARCHIVE_ORIGIN', 'ICODE_CHRYS_ARCHIVE_SIGNING_KEY_FILE', 'ICODE_CHRYS_ARCHIVE_SERVICE_TOKEN_FILE']) {
      delete process.env[key]
    }
    Object.assign(process.env, {
      ICODE_CHRYS_CATALOG_URL: `${intranetOrigin}${prefix}`,
      HOME: join(root, 'home'),
      PATH: '/usr/bin:/bin',
      CHRYS_RESTORE_LOG: join(root, 'restore.log'),
      ICODE_CHRYS_BINARY: target,
      ICODE_DATA_DIR: join(root, 'client-data'),
    })

    let business: Awaited<ReturnType<typeof createBusinessHost>> | undefined
    let control: Awaited<ReturnType<typeof createTeamsServer>> | undefined
    let core: Awaited<ReturnType<typeof startCore>> | undefined
    try {
      control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), businessToken: 'business-token' })
      const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${control!.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body) })
      const session = await post<Session>('/api/admin/bootstrap', { username: 'static-flow-owner', password: 'correct-horse-password' })
      const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'static-flow-node', platform: process.platform }, session.accessToken)

      await resetPluginStores()
      business = await createBusinessHost({ dataDir: join(root, 'business'), token: 'business-token', callToken: 'business-call-token', authorizerComponentId: 'account-access-server', pg: testPgOptions(), controlUrl: control.url })
      const controlPort = Number(new URL(control.url).port)
      await control.close()
      control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, port: controlPort, dataFile: join(root, 'control.json'), businessUrl: business.url, businessToken: 'business-token' })
      const applyServer = async (componentId: string, artifactFile: string) => {
        const bytes = await readFile(artifactFile)
        const parsed = JSON.parse(bytes.toString()) as { version: string; hostApi: string }
        const release: ReleaseManifest = { componentId, version: parsed.version, type: 'feature', artifact: 'artifact.json', sha256: sha256(bytes), publisher: 'integration', hostApi: parsed.hostApi }
        const response = await fetch(`${business!.url}/components/apply`, { method: 'POST', headers: { authorization: 'Bearer business-token', 'content-type': 'application/json' }, body: JSON.stringify({ release, artifact: bytes.toString('base64') }) })
        checkpoint.equal(response.status, 200, await response.text())
      }
      const accountServer = join(root, 'account-server.json')
      await packAccountService(declaredVersions.components['account-access-server'], accountServer)
      await applyServer('account-access-server', accountServer)
      const serverArtifact = join(root, 'server-artifact.json')
      await packChrysReleaseCatalog(declaredVersions.components['chrys-release-catalog-server'], serverArtifact)
      await applyServer('chrys-release-catalog-server', serverArtifact)

      const accountArtifact = await packAccountAccess(declaredVersions.components['account-access'], join(root, 'account-client.json'))
      const clientArtifact = await packAgentAdapterIcode(declaredVersions.components['agent-adapter-icode'], join(root, 'client-artifact.json')) as BundleArtifact
      const materialize = async (name: string, artifact: BundleArtifact) => {
        const manifest = { ...artifact.manifest, sourceKind: artifact.manifest.sourceKind ?? ('teams' as const) }
        const directory = join(root, name)
        await mkdir(directory)
        await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest))
        await Promise.all(Object.entries(artifact.files).map(([file, source]) => writeFile(join(directory, file), source)))
        return { manifest, artifactPath: directory }
      }
      const accountBundle = await materialize('account-client', accountArtifact)
      const chrysBundle = await materialize('chrys-client', clientArtifact)
      await installClientPlatformFixture(join(root, 'client-data'), {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
      core = await startCore({ port: 0, credential: 'local-secret', controlUrl: control.url, nodeId: node.nodeId, nodeCredential: node.credential,
        businessUrl: business.url, dataDir: join(root, 'client-data'), heartbeatMs: 25, telemetryFlushMs: 10, initialBundles: [accountBundle, chrysBundle] })
      const auth = { authorization: 'Bearer local-secret', 'content-type': 'application/json' }
      const account = await fetch(`http://127.0.0.1:${core.port}/api/bundles/account-access/call`, { method: 'POST', headers: auth, body: JSON.stringify({ action: 'register', username: 'intranet-user', password: 'correct-horse-password' }) })
      checkpoint.equal(account.status, 200, await account.text())
      const call = <T>(input: unknown) => requestJson<{ result: T }>(`http://127.0.0.1:${core!.port}/api/bundles/agent-adapter-icode/call`, { method: 'POST', headers: auth, body: JSON.stringify(input) }).then(value => value.result)

      const adopted = await call<{ status: { installed: boolean; version?: string } }>({ action: 'status' })
      checkpoint.equal(adopted.status.installed, true)
      checkpoint.equal(adopted.status.version, '1.0.0')

      const clientCatalog = await call<{ archiveOrigin: string; releases: Array<{ version: string; artifacts: Array<{ platform: string; url: string }> }> }>({ action: 'catalog' })
      checkpoint.equal(clientCatalog.archiveOrigin, intranetOrigin)
      checkpoint.equal(clientCatalog.releases.length, 1)
      checkpoint.equal(clientCatalog.releases[0].version, '2.0.0')
      const platformArtifact = clientCatalog.releases[0].artifacts.find(item => item.platform === chrysPlatform())!
      checkpoint.equal(platformArtifact.url, `${intranetOrigin}${prefix}/2.0.0/icode-${chrysPlatform()}-v2.0.0-offline.tar.gz`)

      const started = await call<{ operation: { id: string } }>({ action: 'upgrade', version: '2.0.0', expectedEntry: target })
      startedId = started.operation.id
      const operation = await eventually(
        () => call<{ operation: { result: string; actualVersion?: string; artifact?: { sha256: string } } }>({ action: 'operation', operationId: startedId }),
        value => ['completed', 'rolled-back', 'failed'].includes(value.operation.result),
        30_000,
      )
      checkpoint.equal(operation.operation.result, 'completed', JSON.stringify(operation))
      checkpoint.equal(operation.operation.actualVersion, '2.0.0')
      checkpoint.equal((await probeChrysVersion(target, root, { timeoutMs: 2000 })).output.trim(), '2.0.0')
      checkpoint.equal(await readFile(join(root, 'home', '.chrys', 'settings.yaml'), 'utf8'), 'model: intranet\n')

      traces = await eventually(
        () => requestJson<TelemetryRecord[]>(`${control!.url}/api/telemetry?nodeId=${node.nodeId}`, { headers: { authorization: `Bearer ${session.accessToken}` } }),
        records => {
          const span = records.find(record => record.kind === 'span' && record.name === 'chrys.runtime.upgrade' && record.status === 'ok' && record.attributes?.['operation.id'] === startedId)
          return Boolean(span && ['operation.started', 'operation.completed'].every(name => records.some(record => record.kind === 'event'
            && record.name === name && record.parentSpanId === span.spanId && record.operationId === span.operationId)))
        },
      )
    } finally {
      await core?.close()
      await business?.close()
      await control?.close()
      await new Promise<void>(resolve => intranetServer.close(() => resolve()))
      for (const [key, value] of Object.entries(environment)) { if (value === undefined) delete process.env[key]; else process.env[key] = value }
      await rm(root, { recursive: true, force: true })
    }
  })
})
