// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { create as createTar } from 'tar'
import { Context } from '@deepseek-ai/cordis'
import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { caseTest } from '../../../../../engineering/testing/flow-test.js'
import { extractTarSafely } from '../../../../shared/archive/safe-tar.js'
import { BundleHost } from '../../../../client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'
import { checkedLocalPluginManifestPointer, prepareLocalPlugin } from '../../../../client/plugins/src/local-plugin-package.js'

async function writeSamplePlugin(dir: string, options: {
  id: string
  version: string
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
  await writeFile(join(dir, 'business.js'), `export const version = ${JSON.stringify(options.version)}; export default async function(ctx) { ctx.provide(${JSON.stringify(options.id)}, { version, health: () => true, call: async () => ({ ok: true }) }) }\n`)
  await writeFile(join(dir, 'contract.js'), `export const version = ${JSON.stringify(options.version)}\n`)
  return manifest
}

caseTest('local plugin preparation rejects invalid paths, non-third-party manifests, version drift and unsafe tarballs', {
  category: 'unit',
  reason: 'Input validation for local directories and tarballs is a self-contained filesystem boundary check.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'teams-local-plugin-val-'))
  test.after(() => rm(root, { recursive: true, force: true }))

  assert.throws(() => checkedLocalPluginManifestPointer({ version: '1.0.0' }), /icodeTeams\.manifest/)
  assert.throws(() => checkedLocalPluginManifestPointer({ version: '1.0.0', icodeTeams: { manifest: '../manifest.json' } }), /manifest path/)
  assert.deepEqual(checkedLocalPluginManifestPointer({ version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } }), { pointer: 'dist/manifest.json', version: '1.0.0' })

  await assert.rejects(prepareLocalPlugin({ sourcePath: 'relative/path', root }), /absolute path/)

  const emptyDir = join(root, 'empty')
  await mkdir(emptyDir)
  await assert.rejects(prepareLocalPlugin({ sourcePath: emptyDir, root }), /manifest\.json or package\.json/)

  const badKindDir = join(root, 'bad-kind')
  await writeSamplePlugin(badKindDir, { id: 'bad-kind', version: '1.0.0', sourceKind: 'teams' })
  await assert.rejects(prepareLocalPlugin({ sourcePath: badKindDir, root }), /Host API 6 and sourceKind third-party/)

  const platformDir = join(root, 'platform')
  const platform = await writeSamplePlugin(platformDir, { id: 'platform', version: '1.0.0' })
  await writeFile(join(platformDir, 'manifest.json'), JSON.stringify({ ...platform, pluginScope: { layer: 'platform', id: platform.id } }))
  await assert.rejects(prepareLocalPlugin({ sourcePath: platformDir, root }), /business scope/)

  const linkedRoot = join(root, 'linked-root')
  await symlink(platformDir, linkedRoot, 'junction')
  await assert.rejects(prepareLocalPlugin({ sourcePath: linkedRoot, root }), /symbolic link/)
  const linkedDir = join(root, 'linked-dir')
  await mkdir(linkedDir)
  await symlink(platformDir, join(linkedDir, 'dist'), 'junction')
  await writeFile(join(linkedDir, 'package.json'), JSON.stringify({ version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } }))
  await assert.rejects(prepareLocalPlugin({ sourcePath: linkedDir, root }), /without symbolic links/)
  await symlink(join(linkedDir, 'package.json'), join(emptyDir, 'package.json'))
  await assert.rejects(prepareLocalPlugin({ sourcePath: emptyDir, root }), /regular file/)

  const badApiDir = join(root, 'bad-api')
  await writeSamplePlugin(badApiDir, { id: 'bad-api', version: '1.0.0', hostApi: '5' })
  await assert.rejects(prepareLocalPlugin({ sourcePath: badApiDir, root }), /Host API 6 and sourceKind third-party/)

  const driftDir = join(root, 'drift')
  await writeSamplePlugin(join(driftDir, 'dist'), { id: 'drift', version: '1.0.1' })
  await writeFile(join(driftDir, 'package.json'), JSON.stringify({ name: 'drift', version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } }))
  await assert.rejects(prepareLocalPlugin({ sourcePath: driftDir, root }), /does not match package\.json/)

  const notTgz = join(root, 'plugin.zip')
  await writeFile(notTgz, 'not a tarball')
  await assert.rejects(prepareLocalPlugin({ sourcePath: notTgz, root }), /\.tgz package/)

  const symlinkStage = join(root, 'symlink-src', 'package')
  await writeSamplePlugin(join(symlinkStage, 'dist'), { id: 'sym', version: '1.0.0' })
  await writeFile(join(symlinkStage, 'package.json'), JSON.stringify({ name: 'sym', version: '1.0.0', icodeTeams: { manifest: 'dist/manifest.json' } }))
  await symlink(join(symlinkStage, 'package.json'), join(symlinkStage, 'dist', 'link.js'))
  const symTar = join(root, 'sym.tgz')
  await createTar({ gzip: true, file: symTar, cwd: join(root, 'symlink-src') }, ['package'])
  await assert.rejects(prepareLocalPlugin({ sourcePath: symTar, root }), /unsupported entry type/)
  const stagingRoot = join(root, 'local-plugins-staging')
  const leftovers = await readdir(stagingRoot).catch(() => [])
  assert.deepEqual(leftovers, [])
})

caseTest('queued local reloads cannot undo a disable, removal or change of source', {
  category: 'unit',
  reason: 'Checks the installation reference under the per-plugin change queue using a persistent local inventory.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'teams-reload-'))
  test.after(() => rm(root, { recursive: true, force: true }))
  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'reload-test', emit: () => {} })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 5_000)
  test.after(async () => { await host.close(); await telemetry.shutdown() })
  await host.restore()
  const id = 'queued-plugin'
  const dir = join(root, 'original')
  const other = join(root, 'replacement')
  const manifest = await writeSamplePlugin(dir, { id, version: '1.0.0' })
  const replacement = await writeSamplePlugin(other, { id, version: '1.0.1' })
  const install = () => host.applyLocal(manifest as never, dir, { path: dir })
  const reloadFromSnapshot = () => {
    const [expected] = host.installedReferences()
    assert.ok(expected?.enabled)
    return () => host.applyLocal(manifest as never, dir, { path: dir }, expected)
  }
  await install()
  const beforeDisable = reloadFromSnapshot()
  await Promise.all([host.disable(id), assert.rejects(beforeDisable(), /installation changed/)])
  assert.equal(host.installedReferences()[0]?.enabled, false)
  await host.enable(id)
  const beforeRemoval = reloadFromSnapshot()
  await Promise.all([
    host.removeLocal(id),
    assert.rejects(beforeRemoval(), /installation changed/),
    assert.rejects(host.enable(id), /installation changed/),
  ])
  assert.equal(host.installedReferences().length, 0)
  await install()
  const beforeSwitch = reloadFromSnapshot()
  await Promise.all([
    host.applyLocal(replacement as never, other, { path: other }),
    assert.rejects(beforeSwitch(), /installation changed/),
  ])
  assert.equal(host.installedReferences()[0]?.local?.path, other)
  assert.equal(host.installedReferences()[0]?.current.manifest.version, '1.0.1')
})

caseTest('local plugin provenance cannot collide with market plugins or pass corrupted inventory restoration', {
  category: 'unit',
  reason: 'Provenance isolation and inventory validation are deterministic BundleHost unit checks.',
}, async test => {
  const root = await mkdtemp(join(tmpdir(), 'teams-local-provenance-'))
  const cleanups: Array<() => Promise<unknown> | unknown> = [() => rm(root, { recursive: true, force: true })]
  test.after(async () => {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups].reverse()) {
      try { await cleanup() } catch (error) { errors.push(error) }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'local plugin provenance cleanup failed')
  })
  const dir = join(root, 'plugin')
  const manifest = await writeSamplePlugin(dir, { id: 'shared-id', version: '1.0.0' })

  const context = new Context()
  const telemetry = setupTelemetry({ serviceName: 'local-provenance-test', emit: () => {} })
  telemetry.provide(context)
  const host = new BundleHost(context, createClientInstallationServices(join(root, 'archive'), join(root, 'native-inventory.json')), createPluginIsolationObservation, 5_000)
  await host.restore()
  cleanups.push(async () => { await host.close(); await telemetry.shutdown() })

  const market = { name: '@teams-user-11111111-1111-4111-8111-111111111111/shared-id', registry: 'https://registry.example/' }
  await host.applyLocal(manifest as never, dir, { path: dir })
  await assert.rejects(host.applyMarket(manifest as never, dir, market), /different (?:npm package or )?delivery source/)
  await host.removeLocal('shared-id')

  await host.applyMarket(manifest as never, dir, market)
  await assert.rejects(host.applyLocal(manifest as never, dir, { path: dir }), /different (?:npm package or )?delivery source/)
  await Promise.all([
    host.removeMarket('shared-id'),
    assert.rejects(host.enable('shared-id'), /installation changed/),
  ])
  assert.equal(host.installedReferences().length, 0)

  await host.applyLocal(manifest as never, dir, { path: dir })
  await host.close()
  const invFile = join(root, 'native-inventory.json')
  const rows = JSON.parse(await readFile(invFile, 'utf8')) as Array<Record<string, unknown>>
  rows[0].market = market
  await writeFile(invFile, JSON.stringify(rows))
  const nextHost = new BundleHost(context, createClientInstallationServices(join(root, 'archive'), invFile), createPluginIsolationObservation, 5_000)
  await assert.rejects(nextHost.restore(), /invalid native plugin installation provenance/)
  await nextHost.close()
})

caseTest('extractTarSafely rejects symlinks, hardlinks, traversal, prefix escapes, and budget overflows while permitting scoped ancestor dirs', {
  category: 'unit',
  reason: 'Verifies the shared fail-closed archive seam against CVE-2026-140238/140244/140246 symlink, hardlink, path-escape, and entry-budget attack vectors.',
}, async test => {
  const { link, readdir } = await import('node:fs/promises')
  const root = await mkdtemp(join(tmpdir(), 'teams-safe-tar-'))
  test.after(() => rm(root, { recursive: true, force: true }))

  const hardSrc = join(root, 'hard-src')
  await mkdir(join(hardSrc, 'package'), { recursive: true })
  await writeFile(join(hardSrc, 'package', 'real.txt'), 'ok')
  await link(join(hardSrc, 'package', 'real.txt'), join(hardSrc, 'package', 'hard.txt'))
  const hardTgz = join(root, 'hard.tgz')
  await createTar({ gzip: true, file: hardTgz, cwd: hardSrc }, ['package'])
  const hardDest = join(root, 'hard-dest')
  await mkdir(hardDest)
  await assert.rejects(extractTarSafely({ file: hardTgz, cwd: hardDest, label: 'test tar', allowedPrefixes: ['package'] }), /unsupported entry type/)
  assert.deepEqual(await readdir(hardDest), [])

  const scopedSrc = join(root, 'scoped-src')
  await mkdir(join(scopedSrc, 'node_modules', '@scope', 'pkg'), { recursive: true })
  await writeFile(join(scopedSrc, 'node_modules', '@scope', 'pkg', 'index.js'), 'export const ok = true\n')
  const scopedTgz = join(root, 'scoped.tgz')
  await createTar({ gzip: true, file: scopedTgz, cwd: scopedSrc }, ['node_modules'])
  const scopedDest = join(root, 'scoped-dest')
  await mkdir(scopedDest)
  const scopedResult = await extractTarSafely({
    file: scopedTgz,
    cwd: scopedDest,
    label: 'scoped tool',
    allowedPrefixes: ['node_modules/@scope/pkg'],
  })
  assert.ok(scopedResult.entries >= 4)
  assert.equal(await readFile(join(scopedDest, 'node_modules', '@scope', 'pkg', 'index.js'), 'utf8'), 'export const ok = true\n')

  await writeFile(join(scopedSrc, 'node_modules', 'evil.js'), 'evil')
  const badScopedTgz = join(root, 'bad-scoped.tgz')
  await createTar({ gzip: true, file: badScopedTgz, cwd: scopedSrc }, ['node_modules'])
  const badScopedDest = join(root, 'bad-scoped-dest')
  await mkdir(badScopedDest)
  await assert.rejects(
    extractTarSafely({ file: badScopedTgz, cwd: badScopedDest, label: 'scoped tool', allowedPrefixes: ['node_modules/@scope/pkg'] }),
    /escapes node_modules\/@scope\/pkg\/ root/,
  )
  assert.deepEqual(await readdir(badScopedDest), [])

  const budgetDest = join(root, 'budget-dest')
  await mkdir(budgetDest)
  await assert.rejects(
    extractTarSafely({ file: scopedTgz, cwd: budgetDest, label: 'budget tar', maxEntries: 2 }),
    /maximum entry count/,
  )
  assert.deepEqual(await readdir(budgetDest), [])
  await assert.rejects(
    extractTarSafely({ file: scopedTgz, cwd: budgetDest, label: 'budget tar', maxExtractedBytes: 5 }),
    /extracted size exceeds limit/,
  )
  assert.deepEqual(await readdir(budgetDest), [])

  const posixTarEntry = (name: string, typeflag: string, body = Buffer.alloc(0), linkname = ''): Buffer => {
    const header = Buffer.alloc(512, 0)
    header.write(name, 0, 100, 'utf8')
    header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.fill(0x20, 148, 156)
    header.write(typeflag, 156, 1, 'ascii')
    if (linkname) header.write(linkname, 157, 100, 'utf8')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]!
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    const pad = body.length % 512 === 0 ? 0 : 512 - (body.length % 512)
    return Buffer.concat([header, body, Buffer.alloc(pad, 0)])
  }
  const tarEof = Buffer.alloc(1024, 0)

  const symlinkTar = join(root, 'symlink.tar')
  await writeFile(symlinkTar, Buffer.concat([
    posixTarEntry('package/ok.txt', '0', Buffer.from('ok')),
    posixTarEntry('package/link.txt', '2', Buffer.alloc(0), '/etc/passwd'),
    tarEof,
  ]))
  const symlinkDest = join(root, 'symlink-dest')
  await mkdir(symlinkDest)
  await assert.rejects(
    extractTarSafely({ file: symlinkTar, cwd: symlinkDest, label: 'symlink tar', allowedPrefixes: ['package'] }),
    /unsupported entry type/,
  )
  assert.deepEqual(await readdir(symlinkDest), [])

  const traversalTar = join(root, 'traversal.tar')
  await writeFile(traversalTar, Buffer.concat([
    posixTarEntry('package/ok.txt', '0', Buffer.from('ok')),
    posixTarEntry('package/../../escape.txt', '0', Buffer.from('evil')),
    tarEof,
  ]))
  const traversalDest = join(root, 'traversal-dest')
  await mkdir(traversalDest)
  await assert.rejects(
    extractTarSafely({ file: traversalTar, cwd: traversalDest, label: 'traversal tar', allowedPrefixes: ['package'] }),
    /escapes/,
  )
  assert.deepEqual(await readdir(traversalDest), [])
})
