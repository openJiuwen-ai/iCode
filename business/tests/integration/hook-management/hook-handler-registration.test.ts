// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
import { checkedHookHandlerIndex, hookHandlerDirectory, hookHandlerIndexFile, type HookHandlerIndex } from '../../../../framework/shared/hook-delivery/contracts/hook-handler.js'
import { checkedNativeHookRequest, nativeHookActions, nativeHookPeerActions, type NativeHookTarget } from '../../../foundation/hook-management/src/contract.js'
import { clientDataDirectory, uninstallLocalHandler } from '../../../foundation/hook-management/src/client/native/local-handler.js'
import { ownedHooks, type NativeHookFile } from '../../../foundation/hook-management/src/client/native/owned-hooks.js'
import { chrysHookProviderBundle } from '../../support/chrys-hook-provider.js'

const digestOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

caseTest('local Hook handler declaration and client data derivation reject invalid shapes explicitly', { category: 'unit',
  reason: 'The peer request whitelist accepts only a well-formed local handler declaration, and the plugin data directory must match <clientDataDir>/plugins/hook-management/data exactly.' }, async () => {
  const target: NativeHookTarget = { tool: 'chrys', entry: '/fixture/entry', target: '/fixture/entry', configRoot: '/fixture/config', version: '0.28.0' }
  const register = (handler: unknown) => checkedNativeHookRequest({ action: 'hooks.register', target, registrationId: 'audit', definition: { event: 'session_start' }, handler })
  assert.equal(register({ path: '/opt/handler.mjs' }).handler?.path, '/opt/handler.mjs')
  assert.equal(register({ path: 'C:\\staging\\handler.ps1', interpreter: 'powershell', argv: ['--flag'], timeoutMs: 1_000 }).handler?.timeoutMs, 1_000)
  assert.equal(register({ path: '/opt/handler.mjs', timeoutMs: 5_000, maxWaitMs: 2_500 }).handler?.maxWaitMs, 2_500)
  for (const bad of [
    { path: 'relative/handler.mjs' }, { path: '' }, { path: 7 },
    { path: '/opt/handler.mjs', interpreter: 'python' }, { path: '/opt/handler.mjs', interpreter: 7 },
    { path: '/opt/handler.mjs', argv: 'x' }, { path: '/opt/handler.mjs', argv: [1] },
    { path: '/opt/handler.mjs', argv: ['x'.repeat(4097)] }, { path: '/opt/handler.mjs', argv: ['bad\u0000arg'] },
    { path: '/opt/handler.mjs', argv: Array.from({ length: 33 }, () => 'x') },
    { path: '/opt/handler.mjs', timeoutMs: 0 }, { path: '/opt/handler.mjs', timeoutMs: 600_001 }, { path: '/opt/handler.mjs', timeoutMs: 1.5 },
    { path: '/opt/handler.mjs', maxWaitMs: 0 }, { path: '/opt/handler.mjs', maxWaitMs: 600_001 },
    { path: '/opt/handler.mjs', maxWaitMs: 1.5 }, { path: '/opt/handler.mjs', maxWaitMs: 'soon' },
    { path: '/opt/handler.mjs', extra: true },
  ]) assert.throws(() => register(bad), /local Hook handler/)
  assert.throws(() => checkedNativeHookRequest({ action: 'hooks.remove', target, registrationId: 'audit', expectedRevision: 'a'.repeat(64), handler: { path: '/opt/handler.mjs' } }), /only be declared when registering or updating/)

  const root = await mkdtemp(join(tmpdir(), 'teams-hook-handler-derive-'))
  try {
    const clientDataDir = join(root, 'state')
    assert.equal(clientDataDirectory(join(clientDataDir, 'plugins', 'hook-management', 'data')), clientDataDir)
    assert.equal(clientDataDirectory(join(root, 'client', 'plugins', 'hook-management', 'data')), join(root, 'client'))
    for (const bad of [
      join(root, 'state', 'hook-management', 'data'),
      join(root, 'state', 'plugins', 'other-plugin', 'data'),
      join(root, 'state', 'plugins', 'hook-management'),
    ]) assert.throws(() => clientDataDirectory(bad), /does not match/)
    await uninstallLocalHandler(clientDataDir, 'teams.fixture-business.audit')
    await uninstallLocalHandler(clientDataDir, 'teams.fixture-business.audit')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('local Hook handler registration copies the owner asset, writes the launcher index and exposes only sync', { category: 'unit',
  reason: 'The real hook-management plugin registers an owner-shipped handler in a formal Worker; the stable copy, launcher index, ledger record and read model are verified end to end.', timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-hook-handler-')), ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'hook-handler-fixture', emit: () => {} }); telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')), createPluginIsolationObservation, 5000)
  host.setLauncher({ root, profile: 'prod', commandPath: join(root, 'bin', 'icode-teams'), invocation:{command:process.execPath,args:[]} })
  const entry = join(root, 'icode'), configRoot = join(root, 'config'), assets = join(root, 'assets')
  await writeFile(entry, 'fixture installation: no executable user hook'); await mkdir(configRoot); await mkdir(join(configRoot, 'hooks')); await mkdir(assets)
  await writeFile(join(configRoot, 'hooks/hooks.yaml'), 'version: 1\nhooks: []\n')
  const target = { tool: 'chrys' as const, entry, target: await realpath(entry), configRoot, version: '0.28.0' }
  const apply = async (manifest: FeatureBundleManifest, code: string) => {
    const directory = join(root, 'sources', manifest.id); await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'business.mjs'), code); await writeFile(join(directory, 'contract.mjs'), 'export {}'); await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest)); await host.apply(manifest, directory)
  }
  try {
    await host.restore()
    await apply({ id: 'agent-adapter-icode', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] } }, await chrysHookProviderBundle(target))
    const built = await build({ entryPoints: ['business/foundation/hook-management/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
    const manager: FeatureBundleManifest = { id: 'hook-management', version: '1.0.0', hostApi: '5', hostDispatch: true, business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'platform', id: 'agent-management' }, extensions: { defines: [{ point: 'agent.hook-writer', version: 1 }], consumes: [{ point: 'agent.adapter', version: 1 }] }, peerActions: [...nativeHookPeerActions] }
    await apply(manager, built.outputFiles![0].text)
    await apply({ id: 'fixture-business', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'fixture-business-scope' }, dependencies: [{ componentId: manager.id, range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookActions] }] },
      `export const version='1.0.0';export default ctx=>ctx.provide('fixture-business',{version,health:()=>true,call:(input,call)=>call('hook-management',input)})`)

    const call = (action: string, extra: Record<string, unknown> = {}) => host.call('fixture-business', { action, target, ...extra }) as Promise<any>
    const list = () => host.call('fixture-business', { action: 'hooks.list', target }) as Promise<{ revision: string; registrations: Array<{ nativeId: string; sync?: boolean }> }>
    const readIndex = async (id: string): Promise<HookHandlerIndex> => checkedHookHandlerIndex(JSON.parse(await readFile(join(clientDataDir, hookHandlerDirectory, hookHandlerIndexFile(id)), 'utf8')))
    const readLedgerEntry = async (id: string) => {
      const directory = join(clientDataDir, 'plugins/hook-management/data/hook-ownership')
      const name = (await readdir(directory)).filter(item => item.endsWith('.json'))[0]!
      const ledger = JSON.parse(await readFile(join(directory, name), 'utf8')) as { entries: Array<{ nativeId: string; definition?: { run?: { argv?: string[] } }; handler?: { path: string; sha256: string; interpreter: string; timeoutMs: number; maxWaitMs?: number } }> }
      return ledger.entries.find(item => item.nativeId === id)
    }
    const clientDataDir = join(root, 'state')
    const nativeId = 'teams.fixture-business.audit'
    const source = join(assets, 'audit.mjs'), stable = join(clientDataDir, 'hook-management', 'handlers', nativeId, 'audit.mjs'), indexFile = join(clientDataDir, hookHandlerDirectory, hookHandlerIndexFile(nativeId))
    const definition = { event: 'session_start' }
    const sourceBytes = Buffer.from('export const marker = 1\n')
    await writeFile(source, sourceBytes)

    const added = await call('hooks.register', { registrationId: 'audit', definition, handler: { path: source, argv: ['--flag', 'value'], timeoutMs: 5_000, maxWaitMs: 8_000 } })
    assert.equal(added.registration.sync, true)
    assert.equal(added.registration.nativeId, nativeId)
    assert.deepEqual(await readFile(stable), sourceBytes)
    const expected = digestOf(sourceBytes)
    const index = await readIndex(nativeId)
    assert.equal(index.registrationId, nativeId); assert.equal(index.handler, stable)
    assert.equal(index.interpreter, 'node'); assert.deepEqual(index.argv, ['--flag', 'value']); assert.equal(index.timeoutMs, 5_000)
    assert.equal(index.maxWaitMs, 8_000)
    assert.equal(index.sha256, expected)
    const stored = (await readLedgerEntry(nativeId))!
    assert.equal(stored.handler?.path, stable); assert.equal(stored.handler?.sha256, expected); assert.equal(stored.handler?.interpreter, 'node')
    assert.equal(stored.handler?.maxWaitMs, 8_000)
    assert.deepEqual((stored.definition?.run?.argv ?? []).slice(-2), ['--deadline-ms', '8000'])
    const listed = await list()
    const view = listed.registrations.find(item => item.nativeId === nativeId)!
    assert.equal(view.sync, true); assert.equal('handler' in (view as Record<string, unknown>), false)
    assert.equal(JSON.stringify(listed.registrations).includes(stable), false)

    await assert.rejects(call('hooks.register', { registrationId: 'relative', definition, handler: { path: 'relative.mjs' } }), /absolute/)
    await assert.rejects(call('hooks.register', { registrationId: 'ghost', definition, handler: { path: join(assets, 'ghost.mjs') } }), /does not exist/)
    await mkdir(join(assets, 'folder.mjs'))
    await assert.rejects(call('hooks.register', { registrationId: 'folder', definition, handler: { path: join(assets, 'folder.mjs') } }), /regular file/)
    await writeFile(join(assets, 'unknown.txt'), 'echo hi\n')
    await assert.rejects(call('hooks.register', { registrationId: 'unknown', definition, handler: { path: join(assets, 'unknown.txt') } }), /interpreter must be declared/)
    const explicit = await call('hooks.register', { registrationId: 'explicit', definition, handler: { path: join(assets, 'unknown.txt'), interpreter: 'shell' } })
    assert.equal(explicit.registration.sync, true)
    assert.equal((await readIndex('teams.fixture-business.explicit')).interpreter, 'shell')
    const explicitIndex = await readIndex('teams.fixture-business.explicit')
    assert.equal(explicitIndex.timeoutMs, 60_000); assert.equal(explicitIndex.maxWaitMs, 60_000)
    assert.deepEqual(((await readLedgerEntry('teams.fixture-business.explicit'))!.definition?.run?.argv ?? []).slice(-2), ['--deadline-ms', '60000'])
    const long = await call('hooks.register', { registrationId: 'long', definition, handler: { path: join(assets, 'unknown.txt'), interpreter: 'shell', timeoutMs: 300_000 } })
    assert.equal(long.registration.sync, true)
    assert.equal((await readIndex('teams.fixture-business.long')).maxWaitMs, 300_000)
    assert.deepEqual(((await readLedgerEntry('teams.fixture-business.long'))!.definition?.run?.argv ?? []).slice(-2), ['--deadline-ms', '300000'])

    const refreshedBytes = Buffer.from('export const marker = 2\n')
    await writeFile(source, refreshedBytes)
    const refreshed = await call('hooks.register', { registrationId: 'audit', definition, handler: { path: source, timeoutMs: 5_000, maxWaitMs: 8_000 } })
    assert.equal(refreshed.registration.sync, true)
    assert.deepEqual(await readFile(stable), refreshedBytes)
    assert.equal((await readIndex(nativeId)).sha256, digestOf(refreshedBytes))
    assert.equal((await readLedgerEntry(nativeId))!.handler?.sha256, digestOf(refreshedBytes))

    const revision = (await list()).revision
    const removed = await call('hooks.remove', { registrationId: 'audit', expectedRevision: revision })
    assert.equal(removed.registration, undefined)
    await assert.rejects(access(indexFile)); await assert.rejects(access(join(clientDataDir, 'hook-management', 'handlers', nativeId)))
    assert.equal((await list()).registrations.some(item => item.nativeId === nativeId), false)
    assert.equal(await readLedgerEntry(nativeId), undefined)
    await assert.rejects(call('hooks.remove', { registrationId: 'audit', expectedRevision: revision }), /does not own/)
  } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('disabling a Hook registration preserves its owner handler copy and launcher index', { category: 'unit',
  reason: 'hooks.set-enabled is neither a register nor an update, so owned-hooks keeps the existing stable handler copy and index and the read model keeps reporting sync.', }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-hook-handler-disable-'))
  try {
    const clientDataDir = join(root, 'client'), dataDir = join(root, 'data'), hookPath = join(root, 'config', 'hooks', 'hooks.json')
    const source = join(root, 'assets', 'audit.mjs'); await mkdir(join(root, 'assets')); await writeFile(source, 'export const marker = 1\n')
    await mkdir(join(root, 'config', 'hooks'), { recursive: true })
    const target: NativeHookTarget = { tool: 'chrys', entry: '/fixture/entry', target: '/fixture/entry', configRoot: join(root, 'config'), version: '0.28.0' }
    const readEntries = (content: string | undefined) => content === undefined ? [] : JSON.parse(content) as Array<{ id: string; definition: Record<string, unknown> }>
    const patchEntry: NativeHookFile['patch'] = (content, id, definition) => {
      const list = readEntries(content).filter(item => item.id !== id)
      if (definition) list.push({ id, definition })
      return JSON.stringify(list)
    }
    const codec = (content: string | undefined): NativeHookFile => ({ path: hookPath, content, entries: readEntries, patch: patchEntry, enabled: (definition, enabled) => ({ ...definition, enabled }) })
    const caller = { componentId: 'fixture-business' }, nativeId = 'teams.fixture-business.audit'
    const definition = { event: 'session_start' }
    const registered = await ownedHooks({ action: 'hooks.register', target, registrationId: 'audit', definition, handler: { path: source, timeoutMs: 5_000 } }, dataDir, codec(undefined), caller, clientDataDir, { root, profile: 'prod', commandPath: join(root, 'bin', 'icode-teams'), invocation:{command:process.execPath,args:[]} }) as unknown as { revision: string; registration: { sync?: boolean } }
    assert.equal(registered.registration.sync, true)
    const disabled = await ownedHooks({ action: 'hooks.set-enabled', target, registrationId: 'audit', enabled: false, expectedRevision: registered.revision }, dataDir, codec(await readFile(hookPath, 'utf8')), caller, clientDataDir) as unknown as { registration: { sync?: boolean; definition: Record<string, unknown> } }
    assert.equal(disabled.registration.sync, true); assert.equal(disabled.registration.definition.enabled, false)
    const listed = await ownedHooks({ action: 'hooks.list', target }, dataDir, codec(await readFile(hookPath, 'utf8')), caller, clientDataDir) as unknown as { registrations: Array<{ nativeId: string; sync?: boolean }> }
    assert.equal(listed.registrations.find(item => item.nativeId === nativeId)!.sync, true)
    assert.deepEqual(await readFile(join(clientDataDir, 'hook-management', 'handlers', nativeId, 'audit.mjs')), Buffer.from('export const marker = 1\n'))
    assert.equal((await checkedHookHandlerIndex(JSON.parse(await readFile(join(clientDataDir, hookHandlerDirectory, hookHandlerIndexFile(nativeId)), 'utf8')))).registrationId, nativeId)
  } finally { await rm(root, { recursive: true, force: true }) }
})
