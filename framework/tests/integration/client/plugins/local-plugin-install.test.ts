// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Context } from '@deepseek-ai/cordis'
import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { installClientPlatformFixture, currentClientPlatformApis } from '../../../../../engineering/testing/client-platform-fixture.js'
import { flowTest, type Assertions, type Flow } from '../../../../../engineering/testing/flow-test.js'
import { startCore } from '../../../../client/core/src/runtime.js'
import { startUiServer } from '../../../../client/gateway/src/server.js'
import { BundleHost } from '../../../../client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'

const run = promisify(execFile)
const cliEntry = resolve('framework/client/cli/src/index.ts')

async function writeSamplePluginFiles(dir: string, options: {
  id: string
  version: string
  reply: string
  hostApi?: string
  sourceKind?: string
}) {
  await mkdir(dir, { recursive: true })
  const manifest = {
    id: options.id,
    version: options.version,
    hostApi: options.hostApi ?? '6',
    sourceKind: options.sourceKind ?? 'third-party',
    activation: 'eager',
    business: 'business.js',
    contract: 'contract.js',
    pluginScope: { layer: 'business', id: options.id },
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
  await writeFile(join(dir, 'business.js'), `export const version = ${JSON.stringify(options.version)}; export default async function(ctx) { ctx.provide(${JSON.stringify(options.id)}, { version, health: () => true, call: async input => ({ reply: ${JSON.stringify(options.reply)}, version, input }) }) }\n`)
  await writeFile(join(dir, 'contract.js'), `export const version = ${JSON.stringify(options.version)}\n`)
  return manifest
}

async function runInstalledCli(installRoot: string, profile: 'prod' | 'test', args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const { stdout, stderr } = await run(process.execPath, ['--import', 'tsx', cliEntry, '--installation', installRoot, profile, ...args], {
    env: { ...process.env, ...extraEnv },
    timeout: 60_000,
  })
  return { stdout: stdout.trim(), stderr: stderr.trim() }
}

async function observeCoreOperation<T>(
  flow: Flow,
  records: TelemetryRecord[],
  expected: { name: string; componentId: string; event?: string },
  body: (check: Assertions) => Promise<T>,
): Promise<T> {
  const start = records.length
  const slice = () => records.slice(start)
  const operation = flow.operation({
    name: expected.name,
    componentId: expected.componentId,
    terminal: 'ok',
    read: slice,
    operationId: () => slice().find(record => record.kind === 'span' && record.name === expected.name && record.componentId === expected.componentId)?.operationId,
    checkpoints: {
      result: {
        event: expected.event ?? 'operation.completed',
        attributes: expected.event ? {} : { name: expected.name },
      },
    },
  })
  return await operation.checkpoint('result', body)
}

flowTest('installed binary client installs, reloads in place, persists and uninstalls local third-party plugins via CLI', { category: 'business', timeout: 120_000 }, async (flow, test) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'teams-local-plugin-')))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  test.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'local plugin install cleanup failed')
  })
  const installRoot = join(root, 'installed-prod')
  const stateDir = join(installRoot, 'state')
  await mkdir(stateDir, { recursive: true })
  await mkdir(join(installRoot, 'logs', 'operations'), { recursive: true })
  await installClientPlatformFixture(stateDir, {}, currentClientPlatformApis)
  const credential = randomBytes(32).toString('base64url')

  const previousInstallRoot = process.env.ICODE_INSTALL_ROOT
  const previousDataDir = process.env.ICODE_DATA_DIR
  const previousCredential = process.env.ICODE_LOCAL_CREDENTIAL
  process.env.ICODE_INSTALL_ROOT = installRoot
  process.env.ICODE_DATA_DIR = stateDir
  process.env.ICODE_LOCAL_CREDENTIAL = credential
  cleanups.push(() => {
    if (previousInstallRoot === undefined) delete process.env.ICODE_INSTALL_ROOT; else process.env.ICODE_INSTALL_ROOT = previousInstallRoot
    if (previousDataDir === undefined) delete process.env.ICODE_DATA_DIR; else process.env.ICODE_DATA_DIR = previousDataDir
    if (previousCredential === undefined) delete process.env.ICODE_LOCAL_CREDENTIAL; else process.env.ICODE_LOCAL_CREDENTIAL = previousCredential
  })

  const managedDir = join(root, 'managed-seed')
  const managedManifest = await writeSamplePluginFiles(managedDir, { id: 'managed-core-plugin', version: '1.0.0', reply: 'managed', sourceKind: 'teams' })
  const seedContext = new Context()
  const seedTelemetry = setupTelemetry({ serviceName: 'local-plugin-seed', emit: () => {} })
  seedTelemetry.provide(seedContext)
  const seedHost = new BundleHost(seedContext, createClientInstallationServices(join(stateDir, 'native-artifacts'), join(stateDir, 'native-inventory.json')), createPluginIsolationObservation, 5_000)
  await seedHost.restore()
  await seedHost.apply(managedManifest as never, managedDir)
  await seedHost.close()
  await seedTelemetry.shutdown()

  const records: TelemetryRecord[] = []
  let core = await startCore({ port: 0, credential, dataDir: stateDir, recordTelemetry: record => records.push(record) })
  cleanups.push(async () => { await core.close() })
  const currentOwner = async (): Promise<string> => {
    if (process.platform !== 'win32') return String(process.getuid!())
    const result = await run('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { timeout: 5_000 })
    const match = /^"(?:""|[^"])*","(S-1-[0-9-]+)"\s*$/.exec(result.stdout.trim())
    if (!match) throw new Error('unable to resolve Windows user SID')
    return match[1]!
  }
  const owner = await currentOwner()
  const writeInstallationBinding = async (corePort: number) => {
    const daemonPort = corePort === 46832 ? 46834 : 46832
    const gatewayPort = corePort === 46833 ? 46835 : 46833
    await writeFile(join(stateDir, 'client-management.json'), JSON.stringify({
      schemaVersion: 1,
      profile: 'prod',
      root: installRoot,
      platform: process.platform,
      scope: 'user',
      owner,
      serviceDirectory: join(installRoot, 'services'),
      commandPath: join(installRoot, 'bin', 'icode-teams'),
    }))
    await writeFile(join(stateDir, 'client.env'), [
      `ICODE_INSTALL_ROOT=${installRoot}`,
      'ICODE_PROFILE=prod',
      `ICODE_CORE_PORT=${corePort}`,
      `ICODE_DAEMON_PORT=${daemonPort}`,
      `ICODE_UI_PORT=${gatewayPort}`,
      `ICODE_LOCAL_CREDENTIAL=${credential}`,
    ].join('\n') + '\n', { mode: 0o600 })
  }
  await writeInstallationBinding(core.port)

  const gateway = startUiServer(0, `http://127.0.0.1:${core.port}`, { installRoot, dataDir: stateDir, daemonUrl: `http://127.0.0.1:${core.port}` })
  await once(gateway, 'listening')
  cleanups.push(async () => {
    gateway.closeAllConnections()
    await new Promise<void>(done => gateway.close(() => done()))
    await gateway.closeTrace()
  })
  const uiOrigin = `http://127.0.0.1:${(gateway.address() as { port: number }).port}`

  const distPluginDir = join(root, 'dev-dist-plugin')
  await writeSamplePluginFiles(distPluginDir, { id: 'local-tool', version: '1.0.0', reply: 'build-1' })

  await flow.precondition('installed client still rejects /api/bundles/apply and hides /api/local-plugins/install from Gateway', async (check: Assertions) => {
    const applyResponse = await fetch(`http://127.0.0.1:${core.port}/api/bundles/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ manifest: managedManifest, artifactPath: distPluginDir }),
    })
    check.equal(applyResponse.status, 409)
    const gatewayInstall = await fetch(`${uiOrigin}/api/local-plugins/install`, {
      method: 'POST',
      headers: { origin: uiOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ path: distPluginDir }),
    })
    check.equal(gatewayInstall.status, 404)
  })

  await observeCoreOperation(flow, records, { name: 'plugin.apply', componentId: 'local-tool' }, async (check: Assertions) => {
    const { stdout } = await runInstalledCli(installRoot, 'prod', ['plugin-install-local', distPluginDir])
    const result = JSON.parse(stdout) as { component: { id: string; version: string }; local: { path: string } }
    check.equal(result.component.id, 'local-tool')
    check.equal(result.component.version, '1.0.0')
    check.equal(result.local.path, resolve(distPluginDir))
  })

  await observeCoreOperation(flow, records, { name: 'plugin.call', componentId: 'local-tool' }, async (check: Assertions) => {
    const response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/local-tool/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    })
    check.equal(response.status, 200)
    const body = await response.json() as { result: { reply: string; version: string } }
    check.equal(body.result.reply, 'build-1')
    check.equal(body.result.version, '1.0.0')
  })

  const reloadFromWatch = (watchedPath: string) => fetch(`http://127.0.0.1:${core.port}/api/local-plugins/local-tool/reload`, {
    method: 'POST',
    headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
    body: JSON.stringify({ watchedPath }),
  })
  await flow.precondition('watch reload rejects source changes and component substitutions', async (check: Assertions) => {
    const otherSource = await reloadFromWatch(root)
    check.equal(otherSource.status, 400)
    check.match(await otherSource.text(), /source path has changed/)
    await writeSamplePluginFiles(distPluginDir, { id: 'other-tool', version: '1.0.0', reply: 'different-plugin' })
    const renamed = await reloadFromWatch(distPluginDir)
    check.equal(renamed.status, 400)
    check.match(await renamed.text(), /source changed id/)
  })

  await writeSamplePluginFiles(distPluginDir, { id: 'local-tool', version: '1.0.0', reply: 'build-2-same-version' })
  await observeCoreOperation(flow, records, { name: 'plugin.apply', componentId: 'local-tool' }, async (check: Assertions) => {
    const { stdout } = await runInstalledCli(installRoot, 'prod', ['plugin-local-reload', 'local-tool'])
    const listed = JSON.parse(stdout) as { plugins: Array<{ id: string; version: string; previousVersion?: string }> }
    check.equal(listed.plugins.length, 1)
    check.equal(listed.plugins[0].id, 'local-tool')
    check.equal(listed.plugins[0].previousVersion, '1.0.0')
  })
  await observeCoreOperation(flow, records, { name: 'plugin.call', componentId: 'local-tool' }, async (check: Assertions) => {
    const response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/local-tool/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({ step: 2 }),
    })
    const body = await response.json() as { result: { reply: string } }
    check.equal(body.result.reply, 'build-2-same-version')
  })

  await flow.precondition('Gateway exposes /api/local-plugins read and guards mutations with browser CSRF', async (check: Assertions) => {
    const listResponse = await fetch(`${uiOrigin}/api/local-plugins`)
    check.equal(listResponse.status, 200)
    const listed = await listResponse.json() as { plugins: Array<{ id: string; local: { path: string } }> }
    check.equal(listed.plugins[0]?.id, 'local-tool')
    check.equal(listed.plugins[0]?.local.path, resolve(distPluginDir))
    const unauthReload = await fetch(`${uiOrigin}/api/local-plugins/local-tool/reload`, { method: 'POST', headers: { origin: uiOrigin }, body: '{}' })
    check.equal(unauthReload.status, 401)
    const session = await fetch(`${uiOrigin}/api/browser-session`, { method: 'POST', headers: { origin: uiOrigin } })
    const { csrfToken } = await session.json() as { csrfToken: string }
    const cookie = session.headers.get('set-cookie')!.split(';')[0]!
    const disableResponse = await fetch(`${uiOrigin}/api/local-plugins/local-tool/disable`, {
      method: 'POST',
      headers: { origin: uiOrigin, cookie, 'x-icode-csrf': csrfToken, 'content-type': 'application/json' },
      body: '{}',
    })
    check.equal(disableResponse.status, 200)
    const disabledReload = await reloadFromWatch(distPluginDir)
    check.equal(disabledReload.status, 400)
    check.match(await disabledReload.text(), /watched local plugin is disabled/)
    const enableResponse = await fetch(`${uiOrigin}/api/local-plugins/local-tool/enable`, {
      method: 'POST',
      headers: { origin: uiOrigin, cookie, 'x-icode-csrf': csrfToken, 'content-type': 'application/json' },
      body: '{}',
    })
    check.equal(enableResponse.status, 200)
  })

  const pkgRoot = join(root, 'my-local-pkg')
  await writeSamplePluginFiles(join(pkgRoot, 'dist'), { id: 'local-pkg-tool', version: '0.2.0', reply: 'from-pkg-root' })
  await writeFile(join(pkgRoot, 'package.json'), JSON.stringify({
    name: 'my-unscoped-local-plugin',
    version: '0.2.0',
    icodeTeams: { manifest: 'dist/manifest.json' },
    files: ['dist'],
    license: 'MIT',
  }))
  await observeCoreOperation(flow, records, { name: 'plugin.apply', componentId: 'local-pkg-tool' }, async (check: Assertions) => {
    const { stdout } = await runInstalledCli(installRoot, 'prod', ['plugin-install-local', pkgRoot])
    const result = JSON.parse(stdout) as { component: { id: string; version: string } }
    check.equal(result.component.id, 'local-pkg-tool')
    check.equal(result.component.version, '0.2.0')
  })

  await writeSamplePluginFiles(join(pkgRoot, 'dist'), { id: 'local-pkg-tool', version: '0.2.1', reply: 'from-tgz' })
  await writeFile(join(pkgRoot, 'package.json'), JSON.stringify({
    name: 'my-unscoped-local-plugin',
    version: '0.2.1',
    icodeTeams: { manifest: 'dist/manifest.json' },
    files: ['dist'],
    license: 'MIT',
  }))
  await run('npm', ['pack', '--json'], { cwd: pkgRoot, timeout: 60_000 })
  const tgzName = (await readdir(pkgRoot)).find(name => name.endsWith('.tgz'))
  if (!tgzName) throw new Error('npm pack did not produce a .tgz archive')
  const tgzPath = join(pkgRoot, tgzName)
  await observeCoreOperation(flow, records, { name: 'plugin.apply', componentId: 'local-pkg-tool' }, async (check: Assertions) => {
    const { stdout } = await runInstalledCli(installRoot, 'prod', ['plugin-install-local', tgzPath])
    const result = JSON.parse(stdout) as { component: { id: string; version: string }; local: { path: string } }
    check.equal(result.component.id, 'local-pkg-tool')
    check.equal(result.component.version, '0.2.1')
    check.equal(result.local.path, resolve(tgzPath))
  })
  await observeCoreOperation(flow, records, { name: 'plugin.call', componentId: 'local-pkg-tool' }, async (check: Assertions) => {
    const response = await fetch(`http://127.0.0.1:${core.port}/api/bundles/local-pkg-tool/call`, {
      method: 'POST',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    const body = await response.json() as { result: { reply: string; version: string } }
    check.equal(body.result.reply, 'from-tgz')
    check.equal(body.result.version, '0.2.1')
  })

  const collisionDir = join(root, 'collision-plugin')
  await writeSamplePluginFiles(collisionDir, { id: 'managed-core-plugin', version: '9.9.9', reply: 'hijack' })
  await flow.precondition('local install rejects overwriting a managed plugin, --watch on .tgz, and agent-bound CLI management', async (check: Assertions) => {
    await check.rejects(runInstalledCli(installRoot, 'prod', ['plugin-install-local', collisionDir]), /different delivery source/)
    await check.rejects(runInstalledCli(installRoot, 'prod', ['plugin-install-local', tgzPath, '--watch']), /requires a local plugin directory/)
    const binding = JSON.stringify({ sessionId: 'sess-1', provider: 'test', scope: 'default-context' })
    await check.rejects(runInstalledCli(installRoot, 'prod', ['plugin-install-local', distPluginDir], { ICODE_PLUGIN_CLI_BINDING: binding }), /bound business commands/)
  })

  await core.close()
  await observeCoreOperation(flow, records, { name: 'plugins.restore', componentId: 'teams-core', event: 'plugins.restored' }, async (check: Assertions) => {
    core = await startCore({ port: 0, credential, dataDir: stateDir, recordTelemetry: record => records.push(record) })
    await writeInstallationBinding(core.port)
    const { stdout } = await runInstalledCli(installRoot, 'prod', ['plugin-local-list'])
    const listed = JSON.parse(stdout) as { plugins: Array<{ id: string; version: string }> }
    check.deepEqual(listed.plugins.map(item => item.id).sort(), ['local-pkg-tool', 'local-tool'])
  })

  await observeCoreOperation(flow, records, { name: 'plugin.uninstall', componentId: 'local-tool' }, async (check: Assertions) => {
    const { stdout } = await runInstalledCli(installRoot, 'prod', ['plugin-local-uninstall', 'local-tool'])
    const listed = JSON.parse(stdout) as { plugins: Array<{ id: string }> }
    check.deepEqual(listed.plugins.map(item => item.id), ['local-pkg-tool'])
  })
})
