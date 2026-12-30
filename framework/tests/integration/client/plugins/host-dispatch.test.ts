// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caseTest, checkpoint as assert } from '../../../../../engineering/testing/flow-test.js'
import { setupTelemetry } from '../../../../../observability/telemetry/src/telemetry.js'
import { createPluginIsolationObservation } from '../../../../../observability/telemetry/src/adapters/plugin-isolation.js'
import { BundleHost, checkedManifest } from '../../../../client/plugins/src/bundle-host.js'
import { startCore } from '../../../../client/core/src/runtime.js'
import { createClientInstallationServices } from '../../../../client/plugins/src/installation-services.js'
import type { FeatureBundleManifest } from '../../../../shared/plugin-contracts/declarations.js'
import type { RemoteDelegationBridge } from '../../../../shared/plugin-contracts/remote-delegation.js'
import { checkHostDispatch } from '../../../../shared/plugin-validation/runtime-policy.js'
import { checkedHostDispatch, checkedDispatchActions, checkedHostIdentity, checkedHostOnlyActions, checkedPluginCapabilities, checkedRemoteDelegatedActions, checkedRemoteDelegation } from '../../../../shared/plugin-validation/declarations.js'

caseTest('host dispatch authorizes the requested action only when the requester holds the capability and the target opened that exact action', {category:'unit',reason:'Host-delivered dispatch is a distinct authorization model from static peer calls: the requester holds a capability flag and the target opens exact operation names.'},()=>{
 const requester={id:'requester',hostDispatch:true}
 const target={id:'target',dispatchActions:['hook.run']}
 assert.doesNotThrow(()=>checkHostDispatch(requester,target,{action:'hook.run'}))
 assert.throws(()=>checkHostDispatch(requester,{id:'target',dispatchActions:['hook.write']},{action:'hook.run'}),/did not open.*\(hook\.run\)/)
 assert.throws(()=>checkHostDispatch({id:'requester'},target,{action:'hook.run'}),/did not declare the host dispatch/)
 assert.throws(()=>checkHostDispatch(requester,{id:'target'},{action:'hook.run'}),/did not open.*\(hook\.run\)/)
 assert.throws(()=>checkHostDispatch(requester,undefined,{action:'hook.run'},'agent-resources'),/plugin agent-resources did not open.*not installed or active/)
 assert.throws(()=>checkHostDispatch(requester,undefined,{action:'hook.run'}),/did not open/)
 assert.throws(()=>checkHostDispatch(requester,target,undefined),/did not open/)
 assert.throws(()=>checkHostDispatch({id:'acme-evil',hostDispatch:true,sourceKind:'third-party'},target,{action:'hook.run'}),error=>(error as {code?:string}).code==='FORBIDDEN_DISPATCH')
 assert.doesNotThrow(()=>checkHostDispatch(requester,{id:'acme-target',dispatchActions:['hook.run'],sourceKind:'third-party'},{action:'hook.run'}))
 assert.deepEqual(checkedHostDispatch(undefined),undefined)
 assert.equal(checkedHostDispatch(true),true)
 assert.throws(()=>checkedHostDispatch(false),/capability/)
 assert.throws(()=>checkedHostDispatch({actions:['hook.run']}),/capability/)
 assert.deepEqual(checkedDispatchActions(undefined),[])
 assert.deepEqual(checkedDispatchActions(['hook.run']),['hook.run'])
 assert.throws(()=>checkedDispatchActions([]),/exact/)
 assert.throws(()=>checkedDispatchActions(['hook.*']),/exact/)
 assert.throws(()=>checkedDispatchActions(['hook.run','hook.run']),/exact/)
 assert.deepEqual(checkedPluginCapabilities(undefined),[])
 assert.deepEqual(checkedPluginCapabilities(['external-records-v1']),['external-records-v1'])
 assert.throws(()=>checkedPluginCapabilities([]),/capabilities/)
 assert.throws(()=>checkedPluginCapabilities(['BadCap']),/capabilities/)
 assert.throws(()=>checkedPluginCapabilities(['dup','dup']),/capabilities/)
})

caseTest('formal client Workers deliver host dispatch only when both manifest sides opt in and report the requester as caller', {category:'unit',reason:'Real host installation and Worker dispatch verify the host-dispatch channel, target-side opt in and caller identity without static dependencies or ownership scopes.',timeout:30000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-host-dispatch-')),ctx=new Context(),telemetry=setupTelemetry({serviceName:'host-dispatch',emit:()=>{}});telemetry.provide(ctx)
 const host=new BundleHost(ctx,createClientInstallationServices(join(root,'archive'),join(root,'inventory.json')),createPluginIsolationObservation,5000)
 const install=async(manifest:FeatureBundleManifest,code:string)=>{
  const dir=join(root,'sources',manifest.id);await mkdir(dir,{recursive:true});await writeFile(join(dir,'business.mjs'),code);await writeFile(join(dir,'contract.mjs'),'export {}');await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest));await host.apply(manifest,dir)
 }
 try {
  await host.restore()
  await install({id:'dispatch-target',version:'1.0.0',hostApi:'5',sourceKind:'teams',business:'business.mjs',contract:'contract.mjs',dispatchActions:['hook.run']},`export const version='1.0.0';export default (ctx,config)=>ctx.provide('dispatch-target',{version,health:()=>true,call:(input,callPlugin,caller)=>({caller:caller?.componentId??null,action:input.action,echo:input.echo,hasChannel:typeof config.dispatch})})`)
  await install({id:'dispatch-target-closed',version:'1.0.0',hostApi:'5',sourceKind:'teams',business:'business.mjs',contract:'contract.mjs'},`export const version='1.0.0';export default ctx=>ctx.provide('dispatch-target-closed',{version,health:()=>true,call:(input,callPlugin,caller)=>({caller:caller?.componentId??null,action:input.action})})`)
  await install({id:'dispatch-caller',version:'1.0.0',hostApi:'5',sourceKind:'teams',business:'business.mjs',contract:'contract.mjs',hostDispatch:true},`export const version='1.0.0';export default (ctx,config)=>ctx.provide('dispatch-caller',{version,health:()=>true,call:(input)=>config.dispatch.call(input.target,{action:input.action,echo:input.echo})})`)
  await install({id:'dispatch-caller-no-channel',version:'1.0.0',hostApi:'5',sourceKind:'teams',business:'business.mjs',contract:'contract.mjs'},`export const version='1.0.0';export default (ctx,config)=>ctx.provide('dispatch-caller-no-channel',{version,health:()=>true,call:(input)=>config.dispatch?config.dispatch.call(input.target,{action:input.action}):{channel:false}})`)
  await install({id:'dispatch-caller-api4',version:'1.0.0',hostApi:'4',sourceKind:'teams',business:'business.mjs',contract:'contract.mjs',hostDispatch:true},`export const version='1.0.0';export default (ctx,config)=>ctx.provide('dispatch-caller-api4',{version,health:()=>true,call:(input)=>config.dispatch?config.dispatch.call(input.target,{action:input.action}):{channel:false}})`)
  assert.deepEqual(await host.call('dispatch-caller',{target:'dispatch-target',action:'hook.run',echo:'kept'}),{caller:'dispatch-caller',action:'hook.run',echo:'kept',hasChannel:'undefined'})
  await assert.rejects(host.call('dispatch-caller',{target:'dispatch-target-closed',action:'hook.run'}),/dispatch-target-closed did not open.*\(hook\.run\)/)
  await assert.rejects(host.call('dispatch-caller',{target:'dispatch-target',action:'hook.write'}),/dispatch-target did not open.*\(hook\.write\)/)
  await assert.rejects(host.call('dispatch-caller',{target:'dispatch-target',action:'hook.other'}),/dispatch-target did not open.*\(hook\.other\)/)
  await assert.rejects(host.call('dispatch-caller',{target:'agent-resources',action:'builtin.obtain'}),/plugin agent-resources did not open.*not installed or active/)
  assert.deepEqual(await host.call('dispatch-caller-no-channel',{target:'dispatch-target',action:'hook.run'}),{channel:false})
  assert.deepEqual(await host.call('dispatch-caller-api4',{target:'dispatch-target',action:'hook.run'}),{channel:false})
 } finally {await host.close();await telemetry.shutdown();await rm(root,{recursive:true,force:true})}
})

caseTest('host dispatch deadlines and cancellation terminate target Workers before returning and prevent delayed side effects', {category:'unit',reason:'Real Worker dispatch verifies bounded termination, stops a pending delayed write, keeps the requester responsive, and recovers a single target for new requests without replaying the failed write.',timeout:30000},async()=>{
 const root=await mkdtemp(join(tmpdir(),'teams-dispatch-stop-')),ctx=new Context(),telemetry=setupTelemetry({serviceName:'dispatch-stop',emit:()=>{}});telemetry.provide(ctx)
 const host=new BundleHost(ctx,createClientInstallationServices(join(root,'archive'),join(root,'inventory.json')),createPluginIsolationObservation,5000)
 const install=async(manifest:FeatureBundleManifest,code:string)=>{const dir=join(root,'sources',manifest.id);await mkdir(dir,{recursive:true});await writeFile(join(dir,'business.mjs'),code);await writeFile(join(dir,'contract.mjs'),'export {}');await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest));await host.apply(manifest,dir)}
 const target:FeatureBundleManifest={id:'slow-target',version:'1.0.0',hostApi:'5',business:'business.mjs',contract:'contract.mjs',dispatchActions:['hook.slow']}
 const attempts=join(root,'attempts')
 const targetCode=`import{writeFile,appendFile}from'node:fs/promises';import{threadId}from'node:worker_threads';export const version='1.0.0';export default ctx=>ctx.provide('slow-target',{version,health:()=>true,call:async input=>{if(input.action==='ping')return threadId;await appendFile(${JSON.stringify(attempts)},'attempt\\n');await new Promise(resolve=>setTimeout(resolve,200));await writeFile(input.output,'late side effect');return 'done'}})`
 try{
  await host.restore();await install(target,targetCode)
  await install({id:'stop-caller',version:'1.0.0',hostApi:'5',business:'business.mjs',contract:'contract.mjs',hostDispatch:true},`export const version='1.0.0';export default(ctx,config)=>ctx.provide('stop-caller',{version,health:()=>true,call:async input=>{if(input.action==='ping')return 'ready';const controller=new AbortController();let timer;if(input.cancel)timer=setTimeout(()=>controller.abort(),30);try{return await config.dispatch.call('slow-target',{action:'hook.slow',output:input.output},{timeoutMs:input.cancel?1000:30,signal:controller.signal})}finally{clearTimeout(timer)}}})`)
  const output=join(root,'effect')
  const {access}=await import('node:fs/promises')
  const installed=JSON.stringify(host.installed())
  let previous=await host.call('slow-target',{action:'ping'})
  for(const cancel of [false,true]){
   await assert.rejects(host.call('stop-caller',{output,cancel}),error=>(error as Error).name===(cancel?'AbortError':'TimeoutError'))
   assert.equal(host.components().find(item=>item.id==='slow-target')?.health,'critical')
   assert.equal(await host.call('stop-caller',{action:'ping'}),'ready')
   const fresh=await Promise.all(Array.from({length:5},()=>host.call('slow-target',{action:'ping'})))
   assert.notEqual(fresh[0],previous,'a new request replaces the stopped Worker')
   assert.ok(fresh.every(value=>value===fresh[0]),'concurrent new requests share one replacement')
   previous=fresh[0]
   await new Promise(resolve=>setTimeout(resolve,250))
   await assert.rejects(access(output),{code:'ENOENT'})
   assert.equal((await readFile(attempts,'utf8')).trim().split('\n').length,cancel?2:1,'each failed write started once and was never replayed')
   assert.equal(host.components().find(item=>item.id==='slow-target')?.health,'healthy')
   assert.equal(JSON.stringify(host.installed()),installed,'recovery does not change installed versions')
  }
 }finally{await host.close();await telemetry.shutdown();await rm(root,{recursive:true,force:true})}
})

caseTest('manifest validators and BundleHost reject third-party, non-platform, and duplicate hostIdentity or remoteDelegation declarations', {
  category: 'unit',
  reason: 'Declarative identity and remote-delegation capabilities must fail closed at validation and host admission boundaries.',
  timeout: 30_000,
}, async () => {
  const validIdentity = {
    contractVersion: 1 as const,
    statusAction: 'status',
    contentCredentialAction: 'content-credential',
    marketCredentialAction: 'market-credential',
    boundInvokeAction: { from: 'invoke', to: 'invoke-bound' },
    identityMutationActions: ['login', 'logout'],
    identityMutationCliPrefix: 'synth-cli.',
    identityChangeBroadcast: { login: 'login' as const, logout: 'logout' as const },
  }
  const validDelegation = {
    contractVersion: 1 as const,
    channel: 'account' as const,
    delegatedHostOperation: 'remote-content-plan' as const,
    excludeFromStandaloneMigration: true as const,
  }
  const platformOfficial = { sourceKind: 'teams' as const, pluginScope: { layer: 'platform' as const, id: 'synth-id' } }

  assert.deepEqual(checkedHostOnlyActions(['content-credential', 'market-credential']), ['content-credential', 'market-credential'])
  assert.deepEqual(checkedRemoteDelegatedActions(['plan-upload'], platformOfficial), ['plan-upload'])
  assert.ok(checkedHostIdentity(validIdentity, { ...platformOfficial, hostOnlyActions: ['content-credential', 'market-credential'] }))
  assert.ok(checkedRemoteDelegation(validDelegation, platformOfficial))

  for (const untrusted of [
    { sourceKind: 'third-party', pluginScope: { layer: 'platform' as const, id: 'evil' } },
    { sourceKind: 'teams', pluginScope: { layer: 'business' as const, id: 'evil' } },
    { sourceKind: undefined, pluginScope: { layer: 'platform' as const, id: 'evil' } },
  ]) {
    assert.throws(() => checkedHostIdentity(validIdentity, { ...untrusted, hostOnlyActions: ['content-credential', 'market-credential'] }), /official platform plugin/)
    assert.throws(() => checkedRemoteDelegation(validDelegation, untrusted), /official platform plugin/)
    assert.throws(() => checkedRemoteDelegatedActions(['resolve-env'], untrusted), /official platform plugin/)
  }

  assert.throws(
    () => checkedHostIdentity(validIdentity, { ...platformOfficial, hostOnlyActions: ['content-credential'] }),
    /hostOnlyActions/,
  )

  const root = await mkdtemp(join(tmpdir(), 'teams-identity-uniqueness-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'identity-uniqueness', emit: () => {} })
  telemetry.provide(ctx)
  const host = new BundleHost(ctx, createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')), createPluginIsolationObservation, 5_000)
  const writeAndApply = async (manifest: FeatureBundleManifest) => {
    const dir = join(root, 'sources', manifest.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'business.mjs'), `export const version='1.0.0';export default ctx=>ctx.provide(${JSON.stringify(manifest.id)},{version,health:()=>true,call:async()=>({ok:true})})`)
    await writeFile(join(dir, 'contract.mjs'), 'export {}')
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    return host.apply(manifest, dir)
  }
  try {
    await host.restore()
    const first: FeatureBundleManifest = {
      id: 'synth-identity-one',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      pluginScope: { layer: 'platform', id: 'synth-identity-one' },
      hostOnlyActions: ['content-credential', 'market-credential'],
      hostIdentity: validIdentity,
      remoteDelegation: validDelegation,
      business: 'business.mjs',
      contract: 'contract.mjs',
    }
    await writeAndApply(first)

    const secondIdentity: FeatureBundleManifest = {
      ...first,
      id: 'synth-identity-two',
      pluginScope: { layer: 'platform', id: 'synth-identity-two' },
      remoteDelegation: undefined,
    }
    await assert.rejects(() => writeAndApply(secondIdentity), /hostIdentity already declared/)

    const secondChannel: FeatureBundleManifest = {
      id: 'synth-delegation-two',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      pluginScope: { layer: 'platform', id: 'synth-delegation-two' },
      remoteDelegation: validDelegation,
      business: 'business.mjs',
      contract: 'contract.mjs',
    }
    await assert.rejects(() => writeAndApply(secondChannel), /remoteDelegation channel account already declared/)

    assert.throws(() => checkedManifest({ ...first, id: 'third-party-spoof', sourceKind: 'third-party' }), /official platform plugin/)
    assert.throws(() => checkedManifest({ ...secondChannel, id: 'third-party-delegation', sourceKind: 'third-party' }), /official platform plugin/)
  } finally {
    await host.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('synthetic plugin IDs prove Core identity, host-only fencing, and remote delegation routing never depend on hardcoded plugin names', {
  category: 'unit',
  reason: 'Real Core and IsolatedPlugin Workers with synthetic plugin IDs prove manifest-driven routing, channel isolation, and fail-closed third-party rejection.',
  timeout: 45_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'teams-synthetic-identity-'))
  const writeBundle = async (manifest: FeatureBundleManifest, code: string) => {
    const dir = join(root, 'bundles', manifest.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    await writeFile(join(dir, 'contract.mjs'), 'export {}')
    await writeFile(join(dir, 'business.mjs'), code)
    return { manifest, artifactPath: dir }
  }

  const synthIdentityManifest: FeatureBundleManifest = {
    id: 'synth-id-provider',
    version: '1.0.0',
    hostApi: '5',
    activation: 'eager',
    sourceKind: 'teams',
    pluginScope: { layer: 'platform', id: 'synth-id-provider' },
    hostOnlyActions: ['issue-market-token', 'issue-content-token', 'plan-upload'],
    remoteDelegatedActions: ['plan-upload'],
    hostIdentity: {
      contractVersion: 1,
      statusAction: 'who-am-i',
      contentCredentialAction: 'issue-content-token',
      marketCredentialAction: 'issue-market-token',
      boundInvokeAction: { from: 'invoke', to: 'invoke-bound' },
      identityMutationActions: ['sign-in', 'sign-out'],
      identityMutationCliPrefix: 'id-cli.',
      identityChangeBroadcast: { 'sign-in': 'login', 'sign-out': 'logout' },
    },
    remoteDelegation: {
      contractVersion: 1,
      channel: 'account',
      delegatedHostOperation: 'remote-content-plan',
      excludeFromStandaloneMigration: true,
    },
    business: 'business.mjs',
    contract: 'contract.mjs',
  }
  const synthAuthManifest: FeatureBundleManifest = {
    id: 'synth-auth-provider',
    version: '1.0.0',
    hostApi: '5',
    activation: 'eager',
    sourceKind: 'teams',
    pluginScope: { layer: 'platform', id: 'synth-auth-provider' },
    remoteDelegatedActions: ['resolve-secret-env'],
    remoteDelegation: {
      contractVersion: 1,
      channel: 'auth',
      actionAliases: { status: 'list-providers' },
      excludeFromStandaloneMigration: true,
    },
    business: 'business.mjs',
    contract: 'contract.mjs',
  }
  const thirdPartyCallerManifest: FeatureBundleManifest = {
    id: 'untrusted-caller',
    version: '1.0.0',
    hostApi: '6',
    sourceKind: 'third-party',
    pluginScope: { layer: 'business', id: 'untrusted-caller' },
    business: 'business.mjs',
    contract: 'contract.mjs',
  }

  const synthIdBundle = await writeBundle(
    synthIdentityManifest,
    `export const version='1.0.0'
export default (ctx, config) => ctx.provide('synth-id-provider', {
  version,
  health: () => true,
  call: async (input, _callPlugin, caller, context) => {
    if (input.action === 'probe-remote-bridge') {
      const acct = await config.remoteDelegation.callAccount({ action: 'who-am-i' })
      let authDenied = false
      try { await config.remoteDelegation.callAuth({ action: 'status' }) } catch (err) { authDenied = err?.code === 'remote-delegation-forbidden' }
      return { acct, authDenied }
    }
    return { action: input.action, caller: caller ?? null, hostOperation: context?.hostOperation ?? null }
  },
})`,
  )
  const synthAuthBundle = await writeBundle(
    synthAuthManifest,
    `export const version='1.0.0'
export default (ctx, config) => ctx.provide('synth-auth-provider', {
  version,
  health: () => true,
  call: async (input, _callPlugin, caller) => {
    if (input.action === 'probe-remote-bridge') {
      const auth = await config.remoteDelegation.callAuth({ action: 'list-providers' })
      let acctDenied = false
      try { await config.remoteDelegation.callAccount({ action: 'who-am-i' }) } catch (err) { acctDenied = err?.code === 'remote-delegation-forbidden' }
      return { auth, acctDenied }
    }
    return { action: input.action, caller: caller ?? null }
  },
})`,
  )
  const thirdPartyBundle = await writeBundle(
    thirdPartyCallerManifest,
    `export const version='1.0.0';export default ctx=>ctx.provide('untrusted-caller',{version,health:()=>true,call:async()=>({ok:true})})`,
  )

  const credential = 'synth-core-secret'
  const core = await startCore({
    port: 0,
    credential,
    dataDir: join(root, 'local-core'),
    initialBundles: [synthIdBundle, synthAuthBundle],
  })
  const authHeader = { authorization: `Bearer ${credential}`, 'content-type': 'application/json' }
  try {
    const capsRes = await fetch(`http://127.0.0.1:${core.port}/api/remote-delegation/capabilities`, { headers: authHeader })
    assert.equal(capsRes.status, 200)
    assert.deepEqual(await capsRes.json(), { excludedMigrationPlugins: ['synth-auth-provider', 'synth-id-provider'] })

    for (const action of ['issue-market-token', 'issue-content-token', 'plan-upload']) {
      const blocked = await fetch(`http://127.0.0.1:${core.port}/api/bundles/synth-id-provider/call`, {
        method: 'POST', headers: authHeader, body: JSON.stringify({ action }),
      })
      assert.equal(blocked.status, 403)
    }

    const signIn = await fetch(`http://127.0.0.1:${core.port}/api/bundles/synth-id-provider/call`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({ action: 'sign-in' }),
    })
    assert.equal(signIn.status, 200)
    assert.equal(signIn.headers.get('x-icode-identity-changed'), 'login')
    const signOut = await fetch(`http://127.0.0.1:${core.port}/api/bundles/synth-id-provider/call`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({ action: 'sign-out' }),
    })
    assert.equal(signOut.status, 200)
    assert.equal(signOut.headers.get('x-icode-identity-changed'), 'logout')

    const delegatedPlan = await fetch(`http://127.0.0.1:${core.port}/api/remote-delegation/account`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({ action: 'plan-upload', delegatedCaller: 'official-consumer' }),
    })
    assert.equal(delegatedPlan.status, 200)
    assert.deepEqual((await delegatedPlan.json() as { result: unknown }).result, {
      action: 'plan-upload',
      caller: { componentId: 'official-consumer', sourceKind: 'teams' },
      hostOperation: 'remote-content-plan',
    })

    for (const forbidden of ['issue-market-token', 'sign-in', 'sign-out', 'id-cli.sign-in', 'id-cli.sign-out']) {
      const delegatedBlocked = await fetch(`http://127.0.0.1:${core.port}/api/remote-delegation/account`, {
        method: 'POST', headers: authHeader, body: JSON.stringify({ action: forbidden, delegatedCaller: 'official-consumer' }),
      })
      assert.equal(delegatedBlocked.status, 403, `expected /api/remote-delegation/account to block ${forbidden}`)
    }

    const authAlias = await fetch(`http://127.0.0.1:${core.port}/api/remote-delegation/auth`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({ action: 'status' }),
    })
    assert.equal(authAlias.status, 200)
    assert.deepEqual((await authAlias.json() as { result: unknown }).result, { action: 'list-providers', caller: null })

    const authResolve = await fetch(`http://127.0.0.1:${core.port}/api/remote-delegation/auth`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({ action: 'resolve-secret-env', delegatedCaller: 'official-consumer' }),
    })
    assert.equal(authResolve.status, 200)
    assert.deepEqual((await authResolve.json() as { result: unknown }).result, {
      action: 'resolve-secret-env',
      caller: { componentId: 'official-consumer', sourceKind: 'teams' },
    })

    const missingCaller = await fetch(`http://127.0.0.1:${core.port}/api/remote-delegation/auth`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({ action: 'resolve-secret-env' }),
    })
    assert.equal(missingCaller.status, 403)

    const ctx = new Context()
    const telemetry = setupTelemetry({ serviceName: 'synth-remote-isolation', emit: () => {} })
    telemetry.provide(ctx)
    const remoteHost = new BundleHost(ctx, createClientInstallationServices(join(root, 'remote-archive'), join(root, 'remote-inventory.json')), createPluginIsolationObservation, 5_000)
    const bridge: RemoteDelegationBridge = {
      endpointId: 'ep-synth-1',
      mode: 'remote-headless',
      callAccount: async input => ({ channel: 'account', input }),
      callAuth: async input => ({ channel: 'auth', input }),
    }
    remoteHost.setRemoteDelegation(bridge)
    try {
      await remoteHost.restore()
      await remoteHost.apply(synthIdBundle.manifest, synthIdBundle.artifactPath)
      await remoteHost.apply(synthAuthBundle.manifest, synthAuthBundle.artifactPath)
      await remoteHost.applyLocal(thirdPartyBundle.manifest, thirdPartyBundle.artifactPath, { path: thirdPartyBundle.artifactPath })
      const idProbe = await remoteHost.call('synth-id-provider', { action: 'probe-remote-bridge' }) as { acct: unknown; authDenied: boolean }
      assert.deepEqual(idProbe, { acct: { channel: 'account', input: { action: 'who-am-i' } }, authDenied: true })
      const authProbe = await remoteHost.call('synth-auth-provider', { action: 'probe-remote-bridge' }) as { auth: unknown; acctDenied: boolean }
      assert.deepEqual(authProbe, { auth: { channel: 'auth', input: { action: 'list-providers' } }, acctDenied: true })

      const strippedDir = join(root, 'bundles', 'synth-id-stripped')
      const strippedIdManifest = checkedManifest({
        id: 'synth-id-provider',
        version: '0.9.0',
        hostApi: '5',
        business: 'business.mjs',
        contract: 'contract.mjs',
        sourceKind: 'teams',
        pluginScope: { layer: 'platform', id: 'synth-id-provider' },
      })
      await mkdir(strippedDir, { recursive: true })
      await writeFile(join(strippedDir, 'manifest.json'), JSON.stringify(strippedIdManifest))
      await writeFile(join(strippedDir, 'contract.mjs'), 'export {}')
      await writeFile(join(strippedDir, 'business.mjs'), 'export const version = "0.9.0"; export default function(ctx) { ctx.provide("synth-id-provider", { version, health: () => true, call: () => ({}) }) }')
      await assert.rejects(
        () => remoteHost.apply(strippedIdManifest, strippedDir),
        (error: unknown) => (error as { code?: string }).code === 'INCOMPATIBLE_PLATFORM_DOWNGRADE',
      )

      const dupOnDemandManifest = checkedManifest({
        id: 'synth-id-dup-ondemand',
        version: '1.0.0',
        hostApi: '5',
        activation: 'on-demand',
        business: 'business.mjs',
        contract: 'contract.mjs',
        sourceKind: 'teams',
        pluginScope: { layer: 'platform', id: 'synth-id-dup-ondemand' },
        hostOnlyActions: ['issue-market-token', 'issue-content-token'],
        hostIdentity: {
          contractVersion: 1,
          statusAction: 'who-am-i',
          contentCredentialAction: 'issue-content-token',
          marketCredentialAction: 'issue-market-token',
          identityMutationActions: ['sign-in'],
        },
      })
      const dupOnDemandBundle = await writeBundle(dupOnDemandManifest, 'export const version = "1.0.0"; export default function(ctx) { ctx.provide("synth-id-dup-ondemand", { version, health: () => true, call: () => ({}) }) }')
      const dupServices = createClientInstallationServices(join(root, 'dup-archive'), join(root, 'dup-inventory.json'))
      const dupHost = new BundleHost(ctx, dupServices, createPluginIsolationObservation, 5_000)
      try {
        await dupHost.restore()
        await dupHost.apply(synthIdBundle.manifest, synthIdBundle.artifactPath)
        const existingBaseline = dupHost.installed().find(entry => entry.current.manifest.id === 'synth-id-provider')!
        const dupArchiveDir = await dupServices.archive.archive(dupOnDemandManifest, dupOnDemandBundle.artifactPath)
        const dupDigest = dupArchiveDir.split(/[\\/]/).pop()!
        await assert.rejects(
          () => dupHost.restoreFrozenCombination([
            existingBaseline,
            { current: { manifest: dupOnDemandManifest, digest: dupDigest }, enabled: true },
          ], ['synth-id-provider', 'synth-id-dup-ondemand'], true, 'version'),
          (error: unknown) => (error as { code?: string }).code === 'DUPLICATE_HOST_IDENTITY',
        )
      } finally {
        await dupHost.close()
      }
    } finally {
      await remoteHost.close()
      await telemetry.shutdown()
    }

    const partialCore = await startCore({
      port: 0,
      credential,
      dataDir: join(root, 'partial-core'),
      initialBundles: [synthIdBundle],
    })
    try {
      const partialCaps = await fetch(`http://127.0.0.1:${partialCore.port}/api/remote-delegation/capabilities`, { headers: authHeader })
      assert.equal(partialCaps.status, 503)
      const partialBody = await partialCaps.json() as { code?: string; error?: string }
      assert.equal(partialBody.code, 'remote-delegation-policy-unavailable')
      assert.match(partialBody.error ?? '', /channel auth/)
    } finally {
      await partialCore.close()
    }

    const disableRes = await fetch(`http://127.0.0.1:${core.port}/api/bundles/synth-auth-provider/disable`, {
      method: 'POST', headers: authHeader, body: JSON.stringify({}),
    })
    if (disableRes.ok) {
      const capsAfterDisable = await fetch(`http://127.0.0.1:${core.port}/api/remote-delegation/capabilities`, { headers: authHeader })
      assert.equal(capsAfterDisable.status, 200)
      assert.deepEqual(await capsAfterDisable.json(), { excludedMigrationPlugins: ['synth-auth-provider', 'synth-id-provider'] })
    }
  } finally {
    await core.close()
    await rm(root, { recursive: true, force: true })
  }
})

caseTest('checkedManifest and BundleHost isolate third-party plugins from privileged fields, config.device, and bindDevice', {
  category: 'unit',
  reason: 'Verifies P0-1 and P0-2 client manifest validation and Worker capability fencing for third-party vs official hostApi 5/6 plugins.',
  timeout: 30_000,
}, async () => {
  const baseThirdParty: FeatureBundleManifest = {
    id: 'acme-client',
    version: '1.0.0',
    hostApi: '5',
    sourceKind: 'third-party',
    business: 'business.mjs',
    contract: 'contract.mjs',
    pluginScope: { layer: 'business', id: 'acme-client' },
  }
  assert.ok(checkedManifest(baseThirdParty))
  assert.ok(checkedManifest({ ...baseThirdParty, capabilities: ['external-records-v1'], dispatchActions: ['datasource.describe'] }))
  assert.throws(() => checkedManifest({ ...baseThirdParty, startup: 'required' }), /startup: 'required'/)
  for (const [field, value] of [
    ['hostOnlyActions', ['secret.op']],
    ['hostDispatch', true],
    ['cliScopeResolver', { action: 'resolve', contractVersion: 1, commands: [] }],
    ['clientInstall', { default: true, capabilities: ['agents'] }],
    ['github', { webhook: false, patEncryption: true }],
    ['scm', { providers: { github: { webhook: false, patEncryption: true } } }],
    ['credentialIdentity', true],
    ['backgroundJobs', { startAction: 'a.start', statusAction: 'a.status', cancelAction: 'a.cancel', retryAction: 'a.retry' }],
    ['initializationActions', ['init.run']],
    ['objectStorage', { bucket: 'default', maxObjectBytes: 1024, maxAccessTtlSeconds: 60, permissions: ['download'] }],
    ['contentStream', { resolveAction: 'content.resolve' }],
    ['apiTokenDelegations', [{ targetComponentId: 'team-groups-server', actions: ['membership.resolve'] }]],
    ['tools', []],
  ] as Array<[string, unknown]>) {
    assert.throws(
      () => checkedManifest({ ...baseThirdParty, [field]: value } as unknown as FeatureBundleManifest),
      /third-party plugin must not declare privileged field/,
    )
  }
  assert.throws(
    () => checkedManifest({ ...baseThirdParty, extensions: { defines: [{ point: 'agent.adapter', version: 1 }] } }),
    /must not define platform or foundation extension point/,
  )
  assert.throws(
    () => checkedManifest({ ...baseThirdParty, extensions: { implements: [{ point: 'workspace.role-capabilities', version: 1, id: 'acme-role' }] } }),
    /must not implement extension point/,
  )
  assert.throws(
    () => checkedManifest({ ...baseThirdParty, extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'chrys' }] } }),
    /must start with its vendor prefix/,
  )
  assert.ok(checkedManifest({
    ...baseThirdParty,
    extensions: { implements: [{ point: 'agent.adapter', version: 1, id: 'acme-agent' }] },
  }))

  const root = await mkdtemp(join(tmpdir(), 'teams-device-isolation-'))
  const ctx = new Context()
  const telemetry = setupTelemetry({ serviceName: 'device-isolation', emit: () => {} })
  telemetry.provide(ctx)
  let bindCalls = 0
  const host = new BundleHost(
    ctx,
    createClientInstallationServices(join(root, 'archive'), join(root, 'inventory.json')),
    createPluginIsolationObservation,
    5_000,
    undefined,
    {
      nodeId: 'node-test-1',
      bind: async (token: string) => {
        bindCalls += 1
        return { nodeId: 'node-test-1', bound: token }
      },
    },
  )
  const writeAndInstall = async (manifest: FeatureBundleManifest, sideload = false) => {
    const dir = join(root, 'sources', manifest.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'contract.mjs'), 'export {}')
    await writeFile(join(dir, 'business.mjs'), `
      export const version = '1.0.0';
      export default (ctx, config) => ctx.provide(${JSON.stringify(manifest.id)}, {
        version,
        health: () => true,
        async call(input) {
          let bindResult = null;
          let bindError = null;
          if (input?.tryBind && config?.device?.bind) {
            try { bindResult = await config.device.bind('tok-1'); } catch (err) { bindError = err?.message ?? String(err); }
          }
          return {
            hasDevice: Boolean(config?.device),
            hasDeviceBind: typeof config?.device?.bind === 'function',
            hasHostDispatch: Boolean(config?.dispatch),
            bindResult,
            bindError,
          };
        },
      });
    `)
    await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest))
    if (sideload) return host.applySideload(manifest, dir)
    return host.apply(manifest, dir)
  }
  try {
    await host.restore()
    await writeAndInstall({
      id: 'official-api5',
      version: '1.0.0',
      hostApi: '5',
      sourceKind: 'teams',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'platform', id: 'official-api5' },
    })
    await writeAndInstall({
      id: 'official-api6',
      version: '1.0.0',
      hostApi: '6',
      sourceKind: 'teams',
      business: 'business.mjs',
      contract: 'contract.mjs',
      pluginScope: { layer: 'business', id: 'official-api6' },
    })
    await writeAndInstall(baseThirdParty, true)

    const official5 = await host.call('official-api5', { tryBind: true }) as { hasDevice: boolean; hasDeviceBind: boolean; bindResult: unknown }
    assert.equal(official5.hasDevice, true)
    assert.equal(official5.hasDeviceBind, true)
    assert.deepEqual(official5.bindResult, { nodeId: 'node-test-1', bound: 'tok-1' })
    assert.equal(bindCalls, 1)

    const official6 = await host.call('official-api6', { tryBind: true }) as { hasDevice: boolean; hasDeviceBind: boolean }
    assert.equal(official6.hasDevice, false)
    assert.equal(official6.hasDeviceBind, false)

    const thirdParty5 = await host.call('acme-client', { tryBind: true }) as { hasDevice: boolean; hasDeviceBind: boolean; hasHostDispatch: boolean }
    assert.equal(thirdParty5.hasDevice, false)
    assert.equal(thirdParty5.hasDeviceBind, false)
    assert.equal(thirdParty5.hasHostDispatch, false)
    assert.equal(bindCalls, 1)
  } finally {
    await host.close()
    await telemetry.shutdown()
    await rm(root, { recursive: true, force: true })
  }
})
