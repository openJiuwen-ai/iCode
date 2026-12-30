// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context, type Logger } from '@deepseek-ai/cordis'
import { build } from 'esbuild'
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost } from '../../../../framework/client/plugins/src/bundle-host.js'
import { createClientInstallationServices } from '../../../../framework/client/plugins/src/installation-services.js'
import type { FeatureBundleManifest } from '../../../../framework/shared/plugin-contracts/declarations.js'
import type { ClientPluginConfig } from '../../../../framework/shared/plugin-contracts/client-service.js'
import type { ObserveService } from '../../../../framework/shared/plugin-contracts/observation.js'
import { checkedDeliveryDeclaration, checkedHookDeliveryRequest, nativeHookPeerActions, type NativeHookTarget } from '../../../foundation/hook-management/src/contract.js'
import { deliverHook, hookDeliveryDeadlineMs, type HookInvocation } from '../../../foundation/hook-management/src/client/native/delivery.js'
import { blockingExecutionTimeoutMs, composedNativeHookDefinition } from '../../../foundation/hook-management/src/client/native/run.js'
import { chrysHookProviderBundle } from '../../support/chrys-hook-provider.js'

interface DeliveryResult { status: string; error?: { type: string; message: string } }

caseTest('Hook delivery forwards auth verbatim and rejects malformed requests and every unresolvable state explicitly', { category: 'unit',
  reason: 'Pure contract and orchestration fixtures pin the caller-less request whitelist, the auth pass-through, the dispatch-channel requirement and the bounded logging fallback.' }, async () => {
  assert.throws(() => checkedHookDeliveryRequest({ action: 'hooks.deliver', registrationId: 'teams.owner.reg', event: 'e', extra: 1 }), /unknown request fields/)
  assert.throws(() => checkedHookDeliveryRequest({ action: 'hooks.deliver', registrationId: 'owner.reg', event: 'e' }), /registration id/)
  assert.throws(() => checkedHookDeliveryRequest({ action: 'hooks.deliver', registrationId: 'teams.owner.reg', event: '' }), /event name/)
  assert.throws(() => checkedHookDeliveryRequest({ action: 'hooks.deliver', registrationId: 'teams.owner.reg', event: 'e', auth: 7 }), /auth/)
  assert.throws(() => checkedHookDeliveryRequest({ action: 'hooks.deliver', registrationId: 'teams.owner.reg', event: 'e', auth: 'x'.repeat(4097) }), /auth/)
  assert.throws(() => checkedHookDeliveryRequest({ action: 'hooks.deliver', registrationId: 'teams.owner.reg', event: 'e', deadlineMs: 0 }), /deadline/)
  assert.throws(() => checkedHookDeliveryRequest({ action: 'hooks.deliver', registrationId: 'teams.owner.reg', event: 'e', deadlineMs: 999_999 }), /deadline/)
  const valid = checkedHookDeliveryRequest({ action: 'hooks.deliver', registrationId: 'teams.owner.reg', event: 'e', payload: { ok: true }, auth: 'token-material' })
  assert.deepEqual({ registrationId: valid.registrationId, event: valid.event, auth: valid.auth }, { registrationId: 'teams.owner.reg', event: 'e', auth: 'token-material' })
  assert.deepEqual(checkedDeliveryDeclaration({ action: 'owner.handle' }), true)
  assert.equal(checkedDeliveryDeclaration({ action: 'Owner.handle' }), false)
  assert.equal(checkedDeliveryDeclaration({ action: 'owner.handle', extra: 1 }), false)
  assert.equal(hookDeliveryDeadlineMs, 30_000)

  const root = await mkdtemp(join(tmpdir(), 'teams-hook-deliver-unit-'))
  try {
    const target = { tool: 'chrys', entry: '/fixture/entry', target: '/fixture/entry', configRoot: '/fixture/config', version: '0.28.0' }
    const entry = (nativeId: string, registrationId: string, extra: Record<string, unknown>) => ({ owner: 'owner-plugin', registrationId, nativeId, definition: {event: 'session_start'}, fingerprint: 'a'.repeat(64), ...extra })
    const ownership = join(root, 'hook-ownership')
    const writeLedger = async (name: string, entries: unknown[], pending?: { before: string; after: string }) => {
      await mkdir(ownership, { recursive: true })
      await writeFile(join(ownership, name), JSON.stringify({ version: 1, target, source: '/fixture/config/hooks/hooks.yaml', entries, ...(pending ? { pending } : {}) }))
    }
    await writeLedger('ledger.json', [
      entry('teams.owner-plugin.reg', 'reg', { delivery: { action: 'owner.handle' }, requiresAuth: true }),
      entry('teams.owner-plugin.blocking', 'blocking', { definition: { event: 'session_start', execution: { mode: 'blocking', timeout_seconds: 0.5, on_error: 'warn' } }, delivery: { action: 'owner.handle' } }),
      entry('teams.owner-plugin.async', 'async', { definition: { event: 'session_start', execution: { mode: 'fire_and_forget', delivery: 'durable', timeout_seconds: 0.5, on_error: 'warn' } }, delivery: { action: 'owner.handle' } }),
      entry('teams.owner-plugin.plain', 'plain', {}),
    ])
    const observe = { run: async (_name: string, _attrs: unknown, callback: (operation: unknown) => unknown) => callback({ id: 'fixture-operation', event() {}, result() {} }) } as unknown as ObserveService
    const logs: unknown[][] = []
    const logger = { error: (...args: unknown[]) => { logs.push(args) } } as unknown as Logger
    const request = (registrationId: string, auth: string | undefined, deadlineMs?: number) => ({ action: 'hooks.deliver' as const, registrationId, event: 'session_start', ...(auth === undefined ? {} : { auth }), ...(deadlineMs === undefined ? {} : { deadlineMs }) })
    const seen: unknown[] = []
    const seenTimeouts: Array<number | undefined> = []
    const dispatching = { call: async (owner: string, input: unknown, options?: { timeoutMs?: number }) => { seen.push({ owner, input }); seenTimeouts.push(options?.timeoutMs); return { ignored: true } } } as unknown as ClientPluginConfig['dispatch']

    const delivered = await deliverHook(request('teams.owner-plugin.reg', 'owner-secret'), root, dispatching, observe, logger)
    assert.deepEqual(delivered, { status: 'delivered' })
    assert.deepEqual(seen[0], { owner: 'owner-plugin', input: { action: 'owner.handle', event: 'session_start', payload: undefined, auth: 'owner-secret' } })
    seenTimeouts.length = 0
    assert.deepEqual(await deliverHook(request('teams.owner-plugin.blocking', undefined), root, dispatching, observe, logger), { status: 'delivered' })
    assert.ok(seenTimeouts[0] !== undefined && seenTimeouts[0] <= 500, `expected blocking timeout <= 500ms, got ${String(seenTimeouts[0])}`)
    assert.deepEqual(await deliverHook(request('teams.owner-plugin.blocking', undefined, 30_000), root, dispatching, observe, logger), { status: 'delivered' })
    assert.ok(seenTimeouts[1] !== undefined && seenTimeouts[1] <= 500, `expected caller deadline capped to <= 500ms, got ${String(seenTimeouts[1])}`)
    assert.deepEqual(await deliverHook(request('teams.owner-plugin.async', undefined, 5_000), root, dispatching, observe, logger), { status: 'delivered' })
    assert.ok(seenTimeouts[2] !== undefined && seenTimeouts[2] > 1_000 && seenTimeouts[2] <= 5_000, `expected non-blocking delivery to keep caller deadline, got ${String(seenTimeouts[2])}`)
    assert.deepEqual(await deliverHook(request('teams.owner-plugin.plain', 'owner-secret'), root, dispatching, observe, logger), { status: 'rejected', error: { type: 'not-deliverable', message: 'Hook registration teams.owner-plugin.plain does not declare a delivery action' } })
    assert.deepEqual(await deliverHook(request('teams.owner-plugin.missing', 'owner-secret'), root, dispatching, observe, logger), { status: 'rejected', error: { type: 'unknown-registration', message: 'Hook registration teams.owner-plugin.missing is not registered' } })
    assert.deepEqual(await deliverHook(request('teams.owner-plugin.reg', 'owner-secret'), root, undefined, observe, logger), { status: 'rejected', error: { type: 'no-dispatch-channel', message: 'The host dispatch channel is unavailable' } })
    let dispatchTimeoutMs: number | undefined
    const timed = await deliverHook(request('teams.owner-plugin.reg', 'owner-secret', 1_000), root, {
      call: async (_owner: string, _input: unknown, options?: { timeoutMs?: number }) => {
        dispatchTimeoutMs = options?.timeoutMs
        throw Object.assign(new Error('fixture deadline'), { name: 'TimeoutError' })
      },
    } as ClientPluginConfig['dispatch'], observe, logger)
    assert.ok(dispatchTimeoutMs !== undefined && dispatchTimeoutMs > 0 && dispatchTimeoutMs <= 1_000, `expected positive dispatch timeout <= 1000ms, got ${String(dispatchTimeoutMs)}`)
    assert.equal(timed.status, 'timeout'); assert.equal(timed.error?.type, 'dispatch-timeout')

    seen.length = 0
    const refusing = { call: async (owner: string, input: unknown) => { seen.push({ owner, input }); throw new Error('owner requires auth') } } as unknown as ClientPluginConfig['dispatch']
    const refused = await deliverHook(request('teams.owner-plugin.reg', undefined), root, refusing, observe, logger)
    assert.equal(refused.status, 'rejected'); assert.match(refused.error!.message, /owner requires auth/)
    assert.deepEqual(seen[0], { owner: 'owner-plugin', input: { action: 'owner.handle', event: 'session_start', payload: undefined } })
    assert.equal(logs.length, 0)

    await writeLedger('ledger.json', [entry('teams.owner-plugin.reg', 'reg', { delivery: { action: 'owner.handle' }, requiresAuth: true })], { before: 'x', after: 'y' })
    assert.deepEqual(await deliverHook(request('teams.owner-plugin.reg', 'owner-secret'), root, undefined, observe, logger), { status: 'rejected', error: { type: 'ledger-unreadable', message: 'An interrupted Hook transaction requires explicit resolution; no configuration was silently replaced' } })
    await writeLedger('ledger.json', [entry('teams.owner-plugin.reg', 'reg', { delivery: { action: 'owner.handle' }, requiresAuth: true })], { before: 'a'.repeat(64), after: 'b'.repeat(64) })
    assert.deepEqual(await deliverHook(request('teams.owner-plugin.reg', 'owner-secret'), root, undefined, observe, logger), { status: 'rejected', error: { type: 'ledger-unreadable', message: 'Hook transaction in progress; retry after management completes' } })

    await writeLedger('ledger.json', [entry('teams.owner-plugin.reg', 'reg', { delivery: { action: 'owner.handle' }, requiresAuth: true })])
    await rm(join(root, 'hook-management'), { recursive: true, force: true })
    await writeFile(join(root, 'hook-management'), 'blocking file')
    assert.deepEqual(await deliverHook(request('teams.owner-plugin.reg', 'owner-secret'), root, dispatching, observe, logger), { status: 'delivered' })
    assert.equal(logs.length, 1); assert.equal(logs[0]?.[0], 'hook-management.invocation.log.failed')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('hook-management forwards auth to its owner through host dispatch while the owner authenticates and records each attempt', { category: 'unit',
  reason: 'The real hook-management business entry runs in a formal Worker; a fixture owner self-authenticates the forwarded auth, asserting the transport never intercepts and bounded invocation logging still records failures.', timeout: 60000 }, async () => {
 const root = await mkdtemp(join(tmpdir(), 'teams-hook-delivery-')), ctx = new Context()
 const telemetry = setupTelemetry({ serviceName: 'hook-delivery-fixture', emit: () => {} }); telemetry.provide(ctx)
 const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'state', 'inventory.json')), createPluginIsolationObservation, 5000)
 host.setLauncher({ root, profile: 'prod', commandPath: join(root, 'bin', 'icode-teams'), invocation:{command:process.execPath,args:[]} })
 const entry = join(root, 'icode'), configRoot = join(root, 'config')
 await writeFile(entry, 'fixture installation: no executable user hook'); await mkdir(configRoot); await mkdir(join(configRoot, 'hooks'))
 await writeFile(join(configRoot, 'hooks/hooks.yaml'), '# preserve user comment\nversion: 1\nhooks: []\n')
const handler = join(root, 'owner-handler.sh'); await writeFile(handler, '#!/bin/sh\nexit 0\n')
 const target = { tool: 'chrys' as const, entry, target: await realpath(entry), configRoot, version: '0.28.0' }
 const apply = async (manifest: FeatureBundleManifest, code: string) => {
  const directory = join(root, 'sources', manifest.id); await mkdir(directory, { recursive: true }); await writeFile(join(directory, 'business.mjs'), code); await writeFile(join(directory, 'contract.mjs'), 'export {}'); await writeFile(join(directory, 'manifest.json'), JSON.stringify(manifest)); await host.apply(manifest, directory)
 }
 try {
  await host.restore()
  await apply({ id: 'agent-adapter-icode', version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' }, extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }, { point: 'agent.hook-writer', version: 1, id: 'chrys' }] } }, await chrysHookProviderBundle(target))
  const standIn = (id: string) => `export const version='1.0.0';export default ctx=>ctx.provide('${id}',{version,health:()=>true,call:async input=>input.action==='hook-writer.targets'?{targets:[]}:input.action==='hook-writer.describe'?{tool:'git',label:'Git',uiBundleId:'${id}',capabilities:{list:true,register:true,update:true,setEnabled:false,remove:true,kinds:['pre-commit'],events:[],payload:'git'}}:{}})`
  for (const id of ['agent-adapter-codex', 'agent-adapter-opencode', 'agent-adapter-pi', 'agent-adapter-dsh', 'agent-adapter-claude-code', 'agent-adapter-agy', 'hook-writer-git'])
    await apply({
      id, version: '1.0.0', hostApi: '4', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'agent-management' },
      extensions: { implements: [id === 'hook-writer-git' ? { point: 'agent.hook-writer', version: 1, id: 'git' } : { point: 'agent.adapter', version: 1, id: id.replace('agent-adapter-', '') }] },
    }, standIn(id))
  const built = await build({ entryPoints: ['business/foundation/hook-management/src/client/index.ts'], bundle: true, format: 'esm', platform: 'node', mainFields: ['module', 'main'], write: false, define: { BUNDLE_VERSION: '"1.0.0"' }, banner: { js: "import {createRequire} from 'node:module';const require=createRequire(import.meta.url);" } })
  const manager: FeatureBundleManifest = { id: 'hook-management', version: '1.0.0', hostApi: '5', hostDispatch: true, business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'platform', id: 'agent-management' }, extensions: { defines: [{ point: 'agent.hook-writer', version: 1 }], consumes: [{ point: 'agent.adapter', version: 1 }] }, peerActions: [...nativeHookPeerActions] }
  await apply(manager, built.outputFiles![0].text)
  const ownerCode = `import { mkdir, writeFile } from 'node:fs/promises';import { join } from 'node:path';
export const version='1.0.0';
const SECRET='owner-secret';
export default (ctx,config)=>ctx.provide('fixture-owner',{version,health:()=>true,call:async(input,callPlugin,caller)=>{
  if(input.action==='fixture.hook-event'){
    if(input.auth!==SECRET)throw new Error('fixture owner refused auth');
    await mkdir(config.dataDir,{recursive:true});
    await writeFile(join(config.dataDir,'received.json'),JSON.stringify({caller:caller?.componentId??null,action:input.action,payload:input.payload??null,auth:input.auth??null}));
    return {ok:true}
  }
  if(input.action==='fixture.hook-boom')throw new Error('fixture owner refused to deliver');
  if(input.action==='fixture.hook-slow'){await new Promise(resolve=>setTimeout(resolve,1000));return {slow:true}}
  return callPlugin('hook-management',input);
}})`
  await apply({ id: 'fixture-owner', version: '1.0.0', hostApi: '5', business: 'business.mjs', contract: 'contract.mjs', pluginScope: { layer: 'business', id: 'fixture-business-scope' }, dispatchActions: ['fixture.hook-event', 'fixture.hook-boom', 'fixture.hook-slow'], dependencies: [{ componentId: manager.id, range: '>=1.0.0 <2.0.0-0', actions: [...nativeHookPeerActions] }] }, ownerCode)
  const ownerDataDir = join(root, 'state/plugins/fixture-owner/data')
  const ownershipDir = join(root, 'state/plugins/hook-management/data/hook-ownership')
  const register = (registrationId: string, declaration: { delivery?: { action: string }; handler?: { path: string; interpreter: 'node' | 'shell' | 'powershell' }; requiresAuth?: boolean } = {}) => host.call('fixture-owner', { action: 'hooks.register', target, registrationId, definition: { event: 'session_start' }, ...declaration }) as Promise<{ registration: { owner: string; requiresAuth?: boolean } }>
  const deliver = (fields: Record<string, unknown>) => host.call(manager.id, { action: 'hooks.deliver', ...fields }) as Promise<DeliveryResult>
  const list = (registrationId: string) => host.call('fixture-owner', { action: 'hooks.list', target, registrationId }) as Promise<{ revision: string; registrations: Array<{ nativeId: string; requiresAuth?: boolean }> }>
  const readLedgerEntry = async (nativeId: string): Promise<{ requiresAuth?: boolean }> => {
   const name = (await readdir(ownershipDir)).filter(item => item.endsWith('.json'))[0]!
   const ledger = JSON.parse(await readFile(join(ownershipDir, name), 'utf8')) as { entries: Array<{ nativeId: string; requiresAuth?: boolean }> }
   return ledger.entries.find(item => item.nativeId === nativeId)!
  }

  const added = await register('example', { delivery: { action: 'fixture.hook-event' }, requiresAuth: true })
  assert.equal(added.registration.owner, 'fixture-owner')
  assert.equal(added.registration.requiresAuth, true)
  assert.equal((await readLedgerEntry('teams.fixture-owner.example')).requiresAuth, true)
  assert.equal((await list('example')).registrations.find(item => item.nativeId === 'teams.fixture-owner.example')!.requiresAuth, true)

  const discovered = await host.call('fixture-owner', { action: 'hook.targets.list' }) as { targets: Array<{ target: NativeHookTarget; label: string; writable: boolean; key?: string }> }
  const discoveredChrys = discovered.targets.find(item => item.target.tool === 'chrys')!
  assert.deepEqual(discoveredChrys.target, target)
  assert.equal(discoveredChrys.writable, true)
  await assert.rejects(host.call('fixture-owner', { action: 'hook.targets.list', extra: true }), /unknown request fields/)
  await assert.rejects(host.call('fixture-owner', { action: 'hook.targets.list', target }), /no parameters/)

  assert.deepEqual(await deliver({ registrationId: 'teams.fixture-owner.example', event: 'session_start', payload: { marker: 'kept' }, auth: 'owner-secret' }), { status: 'delivered' })
  assert.deepEqual(JSON.parse(await readFile(join(ownerDataDir, 'received.json'), 'utf8')), { caller: 'hook-management', action: 'fixture.hook-event', payload: { marker: 'kept' }, auth: 'owner-secret' })

  const missingAuth = await deliver({ registrationId: 'teams.fixture-owner.example', event: 'session_start' })
  assert.equal(missingAuth.status, 'rejected'); assert.match(missingAuth.error!.message, /fixture owner refused auth/)
  const wrongAuth = await deliver({ registrationId: 'teams.fixture-owner.example', event: 'session_start', auth: 'wrong-secret' })
  assert.equal(wrongAuth.status, 'rejected'); assert.match(wrongAuth.error!.message, /fixture owner refused auth/)

  const unknown = await deliver({ registrationId: 'teams.fixture-owner.missing', event: 'session_start', auth: 'owner-secret' })
  assert.equal(unknown.status, 'rejected'); assert.equal(unknown.error?.type, 'unknown-registration')
  await register('plain', { handler: { path: handler, interpreter: 'shell' } })
  assert.equal((await list('plain')).registrations.find(item => item.nativeId === 'teams.fixture-owner.plain')!.requiresAuth, undefined)
  const notDeliverable = await deliver({ registrationId: 'teams.fixture-owner.plain', event: 'session_start', auth: 'owner-secret' })
  assert.equal(notDeliverable.status, 'delivered'); assert.equal((notDeliverable as {exitCode?:number}).exitCode, 0)

  await assert.rejects(deliver({ registrationId: 'teams.fixture-owner.example', event: 'x', extra: true }), /unknown request fields/)
  await assert.rejects(deliver({ registrationId: 'teams.fixture-owner.example', event: '' }), /event name/)
  await assert.rejects(deliver({ registrationId: 'teams.fixture-owner.example', event: 'x', auth: 7 }), /auth/)

  await register('boom', { delivery: { action: 'fixture.hook-boom' } })
  const boom = await deliver({ registrationId: 'teams.fixture-owner.boom', event: 'session_start', auth: 'owner-secret' })
  assert.equal(boom.status, 'rejected'); assert.match(boom.error!.message, /fixture owner refused/)
  const invocations = (await readFile(join(root, 'state/plugins/hook-management/data/hook-management/invocations.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as HookInvocation)
  const failure = invocations.find(item => item.registrationId === 'teams.fixture-owner.boom')!
  assert.equal(failure.status, 'rejected'); assert.equal(failure.owner, 'fixture-owner'); assert.equal(failure.execution, 'dispatch')
  assert.ok(failure.error && /fixture owner refused/.test(failure.error.message) && typeof failure.error.stack === 'string')
  assert.equal(JSON.stringify(invocations).includes('owner-secret'), false)

  await register('temp', { delivery: { action: 'fixture.hook-event' } })
  await host.call('fixture-owner', { action: 'hooks.remove', target, registrationId: 'temp', expectedRevision: (await list('temp')).revision })
  const removed = await deliver({ registrationId: 'teams.fixture-owner.temp', event: 'session_start', auth: 'owner-secret' })
  assert.equal(removed.status, 'rejected'); assert.equal(removed.error?.type, 'unknown-registration')

  await register('slow', { delivery: { action: 'fixture.hook-slow' } })
  const timed = await deliver({ registrationId: 'teams.fixture-owner.slow', event: 'session_start', auth: 'owner-secret', deadlineMs: 300 })
  assert.equal(timed.status, 'timeout'); assert.equal(timed.error?.type, 'dispatch-timeout')

  const ledgerName = (await readdir(ownershipDir)).filter(item => item.endsWith('.json'))[0]!
  const ledgerPath = join(ownershipDir, ledgerName)
  await writeFile(ledgerPath, JSON.stringify({ ...JSON.parse(await readFile(ledgerPath, 'utf8')), pending: { before: 'fixture-before', after: 'fixture-after' } }))
  const blocked = await deliver({ registrationId: 'teams.fixture-owner.example', event: 'session_start', auth: 'owner-secret' })
  assert.equal(blocked.status, 'rejected'); assert.equal(blocked.error?.type, 'ledger-unreadable')
 } finally { await host.close(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})

caseTest('git dispatch forwards the worktree and owner registration from the ownership ledger', {
  category: 'unit', reason: 'The post-commit consumer routes by the registered worktree and registration ID supplied by hook-management.',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-git-delivery-'))
  try {
    const target = { tool: 'git', repo: root, kind: 'post-commit' }
    const entry = { owner: 'owner-plugin', registrationId: 'worktree', nativeId: 'teams.owner-plugin.worktree',
      definition: { event: 'post-commit' }, fingerprint: 'a'.repeat(64), delivery: { action: 'owner.git' } }
    await mkdir(join(root, 'hook-ownership'))
    await writeFile(join(root, 'hook-ownership', 'ledger.json'), JSON.stringify({ version: 1, target, source: root, entries: [entry] }))
    const observe = { run: async (_name: string, _attrs: unknown, callback: (operation: unknown) => unknown) =>
      callback({ id: 'git-delivery', event() {}, result() {} }) } as unknown as ObserveService
    let received: unknown
    const dispatch = { call: async (_owner: string, input: unknown) => { received = input } } as unknown as ClientPluginConfig['dispatch']
    const result = await deliverHook({ action: 'hooks.deliver', event: 'post-commit', registrationId: entry.nativeId }, root,
      dispatch, observe, { error() {} } as unknown as Logger)
    assert.equal(result.status, 'delivered')
    assert.deepEqual(received, { action: 'owner.git', event: 'post-commit', payload: undefined, target: root, registrationId: 'worktree' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('the bounded invocation journal rotates to invocations.1.jsonl once the active file would exceed 1 MiB', { category: 'unit',
  reason: 'The invocation log is a bounded diagnostic: once the active file would cross the 1 MiB cap it is rotated, overwriting the previous rotation, before the new invocation line is appended.' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-hook-deliver-rotate-'))
  try {
    const target = { tool: 'chrys', entry: '/fixture/entry', target: '/fixture/entry', configRoot: '/fixture/config', version: '0.28.0' }
    await mkdir(join(root, 'hook-ownership'), { recursive: true })
    await writeFile(join(root, 'hook-ownership', 'ledger.json'), JSON.stringify({ version: 1, target, source: '/fixture/config/hooks/hooks.yaml', entries: [{ owner: 'owner-plugin', registrationId: 'reg', nativeId: 'teams.owner-plugin.reg', definition: {event: 'session_start'}, fingerprint: 'a'.repeat(64), delivery: { action: 'owner.handle' } }] }))
    const previous = '{"id":"previous"}\n'.repeat(60_000)
    assert.ok(Buffer.byteLength(previous) > 1024 * 1024)
    await mkdir(join(root, 'hook-management'), { recursive: true })
    await writeFile(join(root, 'hook-management', 'invocations.jsonl'), previous)
    const observe = { run: async (_name: string, _attrs: unknown, callback: (operation: unknown) => unknown) => callback({ id: 'fixture-operation', event() {}, result() {} }) } as unknown as ObserveService
    const logger = { error: () => {} } as unknown as Logger
    const dispatch = { call: async () => ({ ok: true }) } as unknown as ClientPluginConfig['dispatch']
    assert.deepEqual(await deliverHook({ action: 'hooks.deliver', registrationId: 'teams.owner-plugin.reg', event: 'session_start' }, root, dispatch, observe, logger), { status: 'delivered' })
    assert.equal(await readFile(join(root, 'hook-management', 'invocations.1.jsonl'), 'utf8'), previous)
    const appended = (await readFile(join(root, 'hook-management', 'invocations.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(appended.length, 1)
    const invocation = JSON.parse(appended[0]) as HookInvocation
    assert.equal(invocation.registrationId, 'teams.owner-plugin.reg'); assert.equal(invocation.status, 'delivered')
  } finally { await rm(root, { recursive: true, force: true }) }
})

caseTest('blocking delivery hooks emit --deadline-ms and bound both validation and dispatch within blocking timeout', {
  category: 'unit',
  reason: 'Verifies that blocking delivery registrations carry --deadline-ms in their generated native run and that deliverHook enforces blockingTimeoutMs across both configuration validation and host dispatch without hanging.',
}, async () => {
  const target: NativeHookTarget = { tool: 'chrys', entry: '/fixture/entry', target: '/fixture/entry', configRoot: '/fixture/config', version: '0.37.0' }
  const launcher = { root: '/fixture', profile: 'prod' as const, commandPath: '/fixture/bin/icode-teams', invocation: { command: '/fixture/bin/node', args: ['/fixture/cli.mjs'] } }

  assert.equal(blockingExecutionTimeoutMs({ event: 'session_start', execution: { mode: 'blocking', timeout_seconds: 3, on_error: 'warn' } }), 3_000)
  assert.equal(blockingExecutionTimeoutMs({ event: 'session_start', execution: { mode: 'blocking', timeout_seconds: 900, on_error: 'warn' } }), 600_000)
  assert.equal(blockingExecutionTimeoutMs({ event: 'session_start', execution: { mode: 'fire_and_forget', delivery: 'durable', timeout_seconds: 8 } }), undefined)

  const blockingDef = composedNativeHookDefinition(
    target,
    { event: 'session_start', execution: { mode: 'blocking', timeout_seconds: 3, on_error: 'warn' } },
    launcher,
    'teams.data-platform.session-start',
    'delivery',
    'session_start',
  ) as { run: { argv: string[] } }
  assert.deepEqual(blockingDef.run.argv.slice(-6), [
    '--registration', 'teams.data-platform.session-start', '--event', 'session_start', '--deadline-ms', '3000',
  ])

  const asyncDef = composedNativeHookDefinition(
    target,
    { event: 'after_turn', execution: { mode: 'fire_and_forget', delivery: 'durable', timeout_seconds: 8, on_error: 'warn' } },
    launcher,
    'teams.data-platform.after-turn',
    'delivery',
    'after_turn',
  ) as { run: { argv: string[] } }
  assert.equal(asyncDef.run.argv.includes('--deadline-ms'), false)

  const root = await mkdtemp(join(tmpdir(), 'teams-hook-blocking-validate-'))
  try {
    await mkdir(join(root, 'hook-ownership'), { recursive: true })
    await writeFile(join(root, 'hook-ownership', 'ledger.json'), JSON.stringify({
      version: 1,
      target,
      source: '/fixture/config/hooks/hooks.yaml',
      entries: [
        {
          owner: 'owner-plugin',
          registrationId: 'session-start',
          nativeId: 'teams.owner-plugin.session-start',
          definition: { event: 'session_start', execution: { mode: 'blocking', timeout_seconds: 0.06, on_error: 'warn' } },
          fingerprint: 'a'.repeat(64),
          delivery: { action: 'owner.handle' },
        },
      ],
    }))
    const observe = { run: async (_name: string, _attrs: unknown, callback: (operation: unknown) => unknown) => callback({ id: 'blocking-validate-op', event() {}, result() {} }) } as unknown as ObserveService
    const logger = { error: () => {} } as unknown as Logger
    let dispatchCalls = 0
    const seenTimeouts: Array<number | undefined> = []
    const dispatch = {
      call: async (_owner: string, _input: unknown, options?: { timeoutMs?: number }) => {
        dispatchCalls += 1
        seenTimeouts.push(options?.timeoutMs)
        return { ok: true }
      },
    } as unknown as ClientPluginConfig['dispatch']

    let releaseHangingValidation: (() => void) | undefined
    const hangingValidation = () => new Promise<void>(resolve => { releaseHangingValidation = resolve })
    const startMs = Date.now()
    const timedOut = await deliverHook(
      { action: 'hooks.deliver', registrationId: 'teams.owner-plugin.session-start', event: 'session_start', deadlineMs: 30_000 },
      root,
      dispatch,
      observe,
      logger,
      undefined,
      hangingValidation,
    )
    const elapsedMs = Date.now() - startMs
    releaseHangingValidation?.()
    assert.equal(timedOut.status, 'timeout')
    assert.equal(timedOut.error?.type, 'execution-timeout')
    assert.equal(dispatchCalls, 0)
    assert.ok(elapsedMs < 1_000, `expected blocking validation timeout well below 1000ms, got ${elapsedMs}ms`)

    const slowButPassingValidation = () => new Promise<void>(resolve => setTimeout(resolve, 25))
    const delivered = await deliverHook(
      { action: 'hooks.deliver', registrationId: 'teams.owner-plugin.session-start', event: 'session_start', deadlineMs: 30_000 },
      root,
      dispatch,
      observe,
      logger,
      undefined,
      slowButPassingValidation,
    )
    assert.equal(delivered.status, 'delivered')
    assert.equal(dispatchCalls, 1)
    assert.ok(seenTimeouts[0] !== undefined && seenTimeouts[0] > 0 && seenTimeouts[0] <= 45,
      `expected dispatch timeout to reflect remaining blocking budget (<=45ms), got ${String(seenTimeouts[0])}`)

    const rejected = await deliverHook(
      { action: 'hooks.deliver', registrationId: 'teams.owner-plugin.session-start', event: 'session_start' },
      root,
      dispatch,
      observe,
      logger,
      undefined,
      async () => { throw new Error('Hook projection changed') },
    )
    assert.equal(rejected.status, 'rejected')
    assert.equal(rejected.error?.type, 'configuration-invalid')
    assert.match(rejected.error?.message ?? '', /Hook projection changed/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
