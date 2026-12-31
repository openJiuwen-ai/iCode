// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { handlePluginMarketRoute, type MarketBundlePort } from '../../../../client/plugins/src/plugin-market-routes.js'
import type { ClientDeviceManagement } from '../../../../shared/plugin-contracts/client-service.js'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { runServer } from 'verdaccio'
import { tarHeader } from '../../../../../engineering/testing/tar-fixtures.js'
import { gunzipSync, gzipSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { BundleHost } from '../../../../client/plugins/src/bundle-host.js'
import { observedOperation } from '../../../../../engineering/testing/observed-operation-flow.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import type { TelemetryRecord } from '../../../../../observability/telemetry/contracts/evidence.js'
import { caseTest, checkpoint, flowTest, type Assertions } from '../../../../../engineering/testing/flow-test.js'
import { prepareNpmPlugin, publishNpmPlugin } from '../../../../client/plugins/src/npm-plugin-package.js'

const name = '@teams-user-11111111-1111-4111-8111-111111111111/example'

flowTest('npm publish and direct installation of an independent plugin into the Native host', { category: 'business' }, async (flow, test) => {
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
  await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' }, files: ['dist'], license: 'MIT', dependencies: { 'unavailable-at-runtime': '1.0.0' }, scripts: { postinstall: 'exit 42' } }))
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
  await flow.precondition('installation rechecks the audience and signed-in account after the verified download', async (check: Assertions) => {
    for (const changed of ['audience', 'account']) {
      const request = Object.assign(Readable.from([JSON.stringify({ name, version: '1.0.0', registry })]), { method: 'POST' }) as IncomingMessage
      let reads = 0
      await check.rejects(handlePluginMarketRoute(request, {} as ServerResponse, new URL('/api/plugin-market/install', registry), {
        nodeId: 'device', dataDir: root, allComponents: () => [], onChanged: () => check.fail('unexpected installation'),
        device: { pluginMarket: async () => ({ nodeId: 'device', registry, accountUserId: 'user', entries: ++reads === 2 && changed === 'audience' ? [] : [{ name }] }) } as ClientDeviceManagement,
        account: { marketCredential: async () => ({ userId: 'user', accessToken: token }),
          status: async () => ({ account: { userId: changed === 'account' ? 'other' : 'user' } }) },
        bundles: {} as MarketBundlePort,
      }), /audience changed/)
      check.equal(reads, 2)
      check.deepEqual(await readdir(join(root, 'npm-plugins')), [])
    }
  })
  const installed = await prepareNpmPlugin({ name, version: '1.0.0', registry, root, token })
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
  await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name, version: '1.0.1', icodeTeams: { manifest: 'dist/manifest.json' }, files: ['dist'], license: 'MIT', dependencies: { 'unavailable-at-runtime': '1.0.0' }, scripts: { postinstall: 'exit 42' } }))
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
  const broken = await prepareNpmPlugin({ name, version: '1.0.1', registry, root, token })
  await writeFile(join(broken.bundleDirectory, 'business.js'), 'export const version = "1.0.1"; export default function() { throw new Error("broken market upgrade") }')
  await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: 'example', terminal: 'error' }, async (check: Assertions) => {
    await check.rejects(host.applyMarket(broken.manifest, broken.bundleDirectory, { name, registry }), /broken market upgrade/)
    check.equal(host.installed()[0].current.manifest.version, '1.0.0')
  })
  await observedOperation(flow, () => records, { name: 'plugin.call', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.deepEqual(await host.call('example', { value: 'retained' }), { value: 'retained', version: '1.0.0' })
  })
  const updated = await prepareNpmPlugin({ name, version: '1.0.1', registry, root, token })
  await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.equal((await host.applyMarket(updated.manifest, updated.bundleDirectory, { name, registry })).version, '1.0.1')
    check.equal(host.installed()[0].previous?.manifest.version, '1.0.0')
  })
  await observedOperation(flow, () => records, { name: 'plugin.rollback', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.equal((await host.rollback('example')).version, '1.0.0')
  })
  const selectedOld = await prepareNpmPlugin({ name, version: '1.0.0', registry, root, token })
  await observedOperation(flow, () => records, { name: 'plugin.apply', componentId: 'example', terminal: 'ok' }, async (check: Assertions) => {
    check.notEqual(selectedOld.workspace, installed.workspace, 're-selecting an existing version prepares it again from the registry')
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

function pluginTarball(extra: { path: string; type?: 'Link' | 'SymbolicLink' | 'FIFO'; size?: number }, business = 'export default function() {}', overrides: Record<string, unknown> = {}) {
  const metadata = { name, version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } }
  const manifest = { id: 'example', version: '1.0.0', hostApi: '6', sourceKind: 'third-party', business: 'business.js', contract: 'contract.js', ...overrides }
  const blocks: Buffer[] = []
  for (const file of [
    { path: 'package/package.json', text: JSON.stringify(metadata) },
    { path: 'package/dist/manifest.json', text: JSON.stringify(manifest) },
    { path: 'package/dist/business.js', text: business },
    { path: 'package/dist/contract.js', text: 'export const v = 1' },
    { ...extra, text: '' },
  ]) {
    const bytes = Buffer.from(file.text)
    const header = tarHeader({ path: file.path, type: 'type' in file ? file.type : 'File', mode: 0o644,
      size: 'size' in file ? file.size : bytes.length, linkpath: 'type' in file ? 'package/package.json' : undefined })
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

caseTest('market downloads bind credentials to the exact scoped registry path and reject corrupt or incomplete bundles', {
  category: 'harness', reason: 'Checks untrusted registry responses and the staging filesystem before plugin activation.',
}, async () => {
  const token = randomBytes(32).toString('base64url')
  const root = await mkdtemp(join(tmpdir(), 'teams-market-rejection-'))
  const path = '/npm/' + name + '/-/example-1.0.0.tgz'
  const versionPath = '/npm/' + name.replace('/', '%2f') + '/1.0.0'
  const unexpected: string[] = []
  let tarball = pluginTarball({ path: 'package/readme' })
  let redirect = '', downloads = 0
  const metadata = { name, version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' }, dist: { tarball: '', integrity: '' } }
  const server = createServer((request, response) => {
    if (![path, versionPath].includes(request.url!) || request.headers.authorization !== 'Bearer ' + token) {
      unexpected.push(request.url!)
      response.writeHead(400).end()
    } else if (request.url === redirect) response.writeHead(302, { location: '/other' }).end()
    else if (request.url === versionPath) response.end(JSON.stringify(metadata))
    else { downloads++; response.end(tarball) }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address !== 'object') throw new Error('registry did not listen')
    const origin = 'http://127.0.0.1:' + address.port
    const registry = origin + '/npm/'
    for (const invalid of [origin + '/other/../npm/', origin + '/%2e/npm/', origin + '/npm/?debug', 'http://example.invalid/']) {
      await checkpoint.rejects(prepareNpmPlugin({ name, version: '1.0.0', registry: invalid, root, token }), /invalid npm plugin registry/)
    }
    const install = () => prepareNpmPlugin({ name, version: '1.0.0', registry, root, token })
    const integrity = () => 'sha512-' + createHash('sha512').update(tarball).digest('base64')
    metadata.dist.integrity = integrity()
    for (const url of [origin + '/other', origin + path + '?x=1', origin + path + '#fragment', origin + path.replace('/npm/', '/fake/../npm/'),
      origin + path.replace('example-', 'other-'), origin + path.replace('1.0.0', '1.0.1'), origin.replace('127.', 'user@127.') + path, 'https://example.invalid' + path]) {
      metadata.dist.tarball = url
      await checkpoint.rejects(install(), /authorized registry/)
    }
    metadata.dist.tarball = origin + path
    metadata.version = '1.0.1'
    await checkpoint.rejects(install(), /identity mismatch/)
    metadata.version = '1.0.0'
    metadata.dist.integrity = 'sha1-unsafe'
    await checkpoint.rejects(install(), /invalid npm plugin integrity/)
    metadata.dist.integrity = 'sha512-' + Buffer.alloc(64).toString('base64')
    for (redirect of [versionPath, path]) await checkpoint.rejects(install(), /fetch failed/)
    redirect = ''
    checkpoint.equal(downloads, 0)
    await checkpoint.rejects(install(), /integrity mismatch/)
    metadata.dist.integrity = integrity()
    metadata.icodeTeams.manifest = 'dist/other.json'
    await checkpoint.rejects(install(), /pointer mismatch/)
    metadata.icodeTeams.manifest = 'dist/manifest.json'
    for (const extra of [
      ...['/absolute', 'other/x', 'package/../x', 'package/C:/x', 'package/a\\b', 'package/NUL.txt', 'package/a.', 'package/x:y',
        'package/dist/business.js', 'package/DIST/other', 'package/dist/contract.js/sub', 'package/dist'].map(path => ({ path })),
      ...(['Link', 'SymbolicLink', 'FIFO'] as const).map(type => ({ path: 'package/link', type })),
      { path: 'package/large', size: 256 * 1024 * 1024 + 1 },
    ]) {
      tarball = pluginTarball(extra)
      metadata.dist.integrity = integrity()
      await checkpoint.rejects(install(), /archive path|archive member/)
    }
    const directories = Array.from({ length: 500 }, (_, index) =>
      tarHeader({ path: 'package/' + index + '/' + 'd/'.repeat(39), type: 'Directory' }))
    tarball = gzipSync(Buffer.concat([...directories, Buffer.alloc(1024)]))
    metadata.dist.integrity = integrity()
    await checkpoint.rejects(install(), /too many path components/)
    tarball = gzipSync(Buffer.concat([gunzipSync(pluginTarball({ path: 'package/readme' })), Buffer.alloc(1)]))
    metadata.dist.integrity = integrity()
    await checkpoint.rejects(install(), /truncated archive/)
    for (const [overrides, error] of [
      [{ assets: ['missing.node'] }, /missing a declared bundle file/],
      [{ startup: 'required' }, /third-party/],
      [{ sourceKind: 'teams' }, /manifest does not match/],
      [{ business: '../other.js' }, /bundle entry/],
      [{ version: '1.0.2' }, /manifest does not match/],
    ] as const) {
      tarball = pluginTarball({ path: 'package/readme' }, undefined, overrides)
      metadata.dist.integrity = integrity()
      await checkpoint.rejects(install(), error)
    }
    for (const code of ['import "not-bundled"', 'export { x } from "./missing.js"', 'require("not-bundled")', 'import("../outside.js")', 'import(variable)', 'require("./business.js" + suffix)']) {
      tarball = pluginTarball({ path: 'package/readme' }, code)
      metadata.dist.integrity = integrity()
      await checkpoint.rejects(install(), /not self-contained/)
    }
    tarball = tarball.subarray(0, tarball.length - 8)
    metadata.dist.integrity = integrity()
    await checkpoint.rejects(install(), /unexpected end|truncated/i)
    metadata.icodeTeams.manifest = 'x'.repeat(2 * 1024 * 1024)
    await checkpoint.rejects(install(), /metadata exceeds/)
    checkpoint.deepEqual(unexpected, [])
    checkpoint.deepEqual(await readdir(join(root, 'npm-plugins')), [])
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(root, { recursive: true, force: true })
  }
})
