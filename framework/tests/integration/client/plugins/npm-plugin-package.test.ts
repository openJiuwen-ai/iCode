// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { runServer } from 'verdaccio'
import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../../client/plugins/src/bundle-host.js'
import { observedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { prepareNpmPlugin, publishNpmPlugin } from '../../../../client/plugins/src/npm-plugin-package.js'

const name = '@teams-user-11111111-1111-4111-8111-111111111111/example'

flowTest('npm publish and pnpm install an independent plugin into the Native host', { category: 'business' }, async (flow, test) => {
  const root = await mkdtemp(join(tmpdir(), 'teams-npm-package-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  test.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'npm plugin package cleanup failed')
  })
  const token = randomBytes(32).toString('base64url')
  const authorizer = createServer(async (request, response) => {
    const parts: Buffer[] = []
    for await (const chunk of request) parts.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(parts).toString('utf8')) as { name?: string; action?: string; packageBytes?: number }
    response.writeHead(request.headers.authorization === `Bearer ${token}` && body.name === name && ['publish', 'read'].includes(String(body.action)) && (body.action !== 'publish' || Number.isSafeInteger(body.packageBytes)) ? 200 : 403, { 'content-type': 'application/json' }).end('{}')
  })
  authorizer.listen(0, '127.0.0.1')
  await once(authorizer, 'listening')
  cleanups.push(async () => { authorizer.closeAllConnections(); await new Promise<void>((done, reject) => authorizer.close((error?: Error) => error ? reject(error) : done())) })
  const control = authorizer.address()
  if (!control || typeof control !== 'object') throw new Error('registry authorizer did not listen')
  const server = await runServer({
    self_path: join(root, 'verdaccio.yaml'), storage: join(root, 'storage'), secret: randomBytes(16).toString('hex'),
    auth: {}, uplinks: {}, web: { enable: false }, server: { keepAliveTimeout: 300 }, teams_trusted_github_ids: ['990000001', '990000002'], teams_promotion_github_ids: [],
    packages: { '@*/*': { access: '$all', publish: '$all', unpublish: [] } },
    plugins: resolve('engineering/release/registry/plugins'), middlewares: { audit: { enabled: false }, 'teams-publish-guard': { enabled: true } },
    teams_control_url: `http://127.0.0.1:${control.port}`,
    log: { type: 'stdout', format: 'json', level: 'error' },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((done, reject) => server.close((error?: Error) => error ? reject(error) : done()))
  })
  const address = server.address()
  if (!address || typeof address !== 'object') throw new Error('registry did not listen')
  const registry = `http://127.0.0.1:${address.port}/`
  const packageDir = join(root, 'independent-source')
  await mkdir(join(packageDir, 'dist'), { recursive: true })
  await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' }, files: ['dist'], license: 'MIT' }))
  await writeFile(join(packageDir, 'dist/manifest.json'), JSON.stringify({ id: 'example', version: '1.0.0', hostApi: '6', sourceKind: 'third-party', activation: 'eager', business: 'business.js', contract: 'contract.js', pluginScope: { layer: 'business', id: 'example' } }))
  await writeFile(join(packageDir, 'dist/business.js'), 'export const version = "1.0.0"; export default async function(ctx) { ctx.provide("example", { version, health: () => true, call: async input => ({ value: input.value, version }) }) }\n')
  await writeFile(join(packageDir, 'dist/contract.js'), 'export const version = "1.0.0"\n')
  const userconfig = join(root, 'npmrc')
  await writeFile(userconfig, `//127.0.0.1:${address.port}/:_authToken=${token}\n`, { mode: 0o600 })
  const run = promisify(execFile)
  await run('npm', ['publish', '--registry', registry, '--userconfig', userconfig], { cwd: packageDir, timeout: 60_000 })
  await flow.precondition('registry denies reads without a business token and blocks unscoped search', async (check: Assertions) => {
    check.equal((await fetch(new URL(name.replace('/', '%2f'), registry))).status, 401)
    check.equal((await fetch(new URL('-/v1/search?text=example', registry))).status, 403)
  })
  const installed = await prepareNpmPlugin({ name, version: '1.0.0', registry, root, pnpm: 'pnpm', token })
  const context = new Context()
  const records: TelemetryRecord[] = []
  const telemetry = setupTelemetry({ serviceName: 'npm-plugin-host-test', emit: record => { records.push(record) } })
  telemetry.provide(context)
  const newHost = () => {
    const value = new BundleHost(context, createClientInstallationServices(join(root, 'host-archive'), join(root, 'native-inventory.json')), createPluginIsolationObservation, 5_000)
    value.setUsageGuard(async () => { throw new Error('old Control usage gate must not govern npm installations') }, () => false,
      async () => { throw new Error('old Control installation gate must not govern npm installations') })
    return value
  }
  let host = newHost()
  await host.restore()
  cleanups.push(async () => { await host.close(); await telemetry.shutdown() })
  await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.equal(installed.manifest.id, 'example')
    check.equal(JSON.parse(await readFile(join(installed.directory, 'package.json'), 'utf8')).version, '1.0.0')
    check.match(installed.directory, /npm-plugins/)
    await check.rejects(stat(resolve(installed.directory, '../../../.npmrc')), { code: 'ENOENT' })
    check.equal((await host.applyMarket(installed.manifest, join(installed.directory, 'dist'), { name, registry })).version, '1.0.0')
    check.deepEqual(host.installed()[0].market, { name, registry })
  })
  await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.deepEqual(await host.call('example', { value: 'live' }), { value: 'live', version: '1.0.0' })
  })
  await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name, version: '1.0.1', icodeTeams: { manifest: 'dist/manifest.json' }, files: ['dist'], license: 'MIT' }))
  await writeFile(join(packageDir, 'dist/manifest.json'), JSON.stringify({ ...installed.manifest, version: '1.0.1' }))
  await writeFile(join(packageDir, 'dist/business.js'), 'export const version = "1.0.1"; export default async function(ctx) { ctx.provide("example", { version, health: () => true, call: async input => ({ value: input.value, version }) }) }\n')
  await writeFile(join(packageDir, 'dist/contract.js'), 'export const version = "1.0.1"\n')
  await writeFile(join(packageDir, 'dist/large.bin'), randomBytes(8 * 1024 * 1024))
  await run('npm', ['pack', '--json'], { cwd: packageDir, timeout: 60_000 })
  const filename = (await readdir(packageDir)).find(entry => entry.endsWith('.tgz'))
  if (!filename) throw new Error('npm pack produced no tarball')
  const tarball = await readFile(join(packageDir, filename))
  await flow.precondition('standard npm publisher handles multi-megabyte attachments without a recursive regex', (check: Assertions) => check.ok(tarball.length > 8 * 1024 * 1024))
  const pageResult = await publishNpmPlugin(tarball, registry, token)
  await flow.precondition('page publication uses the same npm package identity as CLI', check => check.deepEqual(pageResult, { name, version: '1.0.1' }))
  await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.deepEqual(await host.call('example', { value: 'not-auto-upgraded' }), { value: 'not-auto-upgraded', version: '1.0.0' })
  })
  const updated = await prepareNpmPlugin({ name, version: '1.0.1', registry, root, pnpm: resolve('node_modules/pnpm/dist/pnpm.mjs'), token })
  await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.equal((await host.applyMarket(updated.manifest, updated.bundleDirectory, { name, registry })).version, '1.0.1')
    check.equal(host.installed()[0].previous?.manifest.version, '1.0.0')
  })
  await observedOperation(flow, () => records, { name: 'plugin.rollback', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.equal((await host.rollback('example')).version, '1.0.0')
  })
  const selectedOld = await prepareNpmPlugin({ name, version: '1.0.0', registry, root, pnpm: 'pnpm', token })
  await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.notEqual(selectedOld.workspace, installed.workspace, 're-selecting an existing version prepares it again through pnpm')
    check.equal((await host.applyMarket(selectedOld.manifest, selectedOld.bundleDirectory, { name, registry })).version, '1.0.0')
  })
  await host.close()
  host = newHost()
  await observedOperation(flow, () => records, { name: 'plugins.restore', componentId: 'teams-core', terminal: 'ok', event: 'plugins.restored' }, async (check: Assertions) => {
    await host.restore()
    check.equal(host.loaded.get('example')?.manifest.version, '1.0.0')
    check.deepEqual(host.installed()[0].market, { name, registry })
  })
  await observedOperation(flow, () => records, { name: 'plugin.disable', componentId: 'example', terminal: 'ok', event: 'plugin.disabled' }, async (check: Assertions) => {
    await host.disable('example')
    check.equal(host.installed()[0].enabled, false)
  })
  await observedOperation(flow, () => records, { name: 'plugin.enable', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.equal((await host.enable('example')).version, '1.0.0')
  })
  await observedOperation(flow, () => records, { name: 'plugin.uninstall', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    await host.removeMarket('example')
    check.equal(host.installed().length, 0)
  })
  await telemetry.flush()
})
