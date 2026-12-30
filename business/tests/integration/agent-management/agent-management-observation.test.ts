// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

import { importFixtureModule } from '../../../../engineering/testing/fixture-module.js'
import { caseTest } from '../../../../engineering/testing/flow-test.js'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { Context } from '@deepseek-ai/cordis'
import { packAgentAdapterOpenCode } from '../../../domain/agent-adapter-opencode/pack.js'
import { packAgentManagement } from '../../../foundation/agent-management/src/client/pack.js'
import { testAgentExtensions } from '../../support/agent-management/extension-registry-fixture.js'
import releaseVersions from '../../../../engineering/release/versions.json' with { type: 'json' }
import { managementBundles } from './adapter-fixture.js'
import { setupTelemetry } from '../../../../observability/telemetry/src/telemetry.js'
import { businessOperations } from '../../../../observability/diagnostics/src/observability/index.js'
import { createTeamsServer } from '../../../../console/src/server.js'
import { startCore } from '../../../../framework/client/core/src/runtime.js'
import { installClientPlatformFixture } from '../../../../engineering/testing/client-platform-fixture.js'
import { uiApiHostComponentIds } from '../../../../engineering/release/contracts/ui-api.js'
import { SUPPORTED_UI_API_VERSIONS } from '../../../../framework/client/ui/src/contracts/ui.js'
import { requestJson } from '../../../../framework/shared/http/http.js'
import type { BusinessOperation, TelemetryRecord } from '../../../../observability/telemetry/contracts/evidence.js'
import type { NodeRegistration } from '../../../../operations/devices/contracts/device.js'
import type { Session } from '../../../foundation/account-access/contracts/session.js'

function dormantComponentLifecycle() {
  return {
    components: { getSnapshot: () => ({ contractVersion: 1 as const, revision: 0, ready: false, components: [] }), subscribe: () => () => {} },
    dependencies: { call: async () => { throw new Error('Unexpected background component call before readiness') } },
  }
}

async function fixture(root: string) {
  const binary = join(root, 'opencode')
  await writeFile(binary, '#!/bin/sh\ncd "$(dirname "$0")" || exit 1\necho probe >> calls\necho 1.2.3\n', { mode: 0o755 })
  const previous = { ICODE_OPENCODE_COMMAND: process.env.ICODE_OPENCODE_COMMAND, ICODE_PI_COMMAND: process.env.ICODE_PI_COMMAND }
  process.env.ICODE_OPENCODE_COMMAND = binary
  process.env.ICODE_PI_COMMAND = join(root, 'missing-pi')
  return () => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
}

caseTest('Agent Provider optional observation preserves results, errors and process execution counts', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.',  skip: process.platform === 'win32', timeout: 30_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-provider-observation-'))
  const restore = await fixture(root)
  let baseline: unknown
  try {
    const artifact = await packAgentAdapterOpenCode(releaseVersions.components['agent-adapter-opencode'], join(root, 'bundle.json'))
    const management = await packAgentManagement(releaseVersions.components['agent-management'], join(root,'management.json'))
    const managementFile = join(root,'management.mjs'); await writeFile(managementFile, management.files['business.js'])
    const managementPlugin = (await importFixtureModule(pathToFileURL(managementFile).href)).default
    const moduleFile = join(root, 'business.mjs')
    await writeFile(moduleFile, artifact.files['business.js'])
    const plugin = (await importFixtureModule(pathToFileURL(moduleFile).href)).default
    for (const mode of ['off', 'on', 'throw', 'reject', 'hung'] as const) {
      await writeFile(join(root, 'calls'), '')
      const records: TelemetryRecord[] = []
      const telemetry = setupTelemetry({ serviceName: 'provider-observation', nodeId: 'local-test', enabled: mode !== 'off', deliveryTimeoutMs: 20,
        emit(record) {
          if (mode === 'throw') throw new Error('receiver unavailable')
          if (mode === 'reject') return Promise.reject(new Error('receiver unavailable'))
          if (mode === 'hung') return new Promise<void>(() => {})
          records.push(record)
        },
      })
      const ctx = new Context()
      telemetry.provide(ctx)
      try {
        await ctx.plugin(plugin)
        await ctx.plugin(managementPlugin,{dataDir:join(root,mode,'plugins','agent-management','data'),extensions:testAgentExtensions(),...dormantComponentLifecycle()})
        const adapter = ctx.get('agent-adapter-opencode') as {call(input:unknown):Promise<any>}
        const service=ctx.get('agent-management') as {call(input:unknown,call:(id:string,input:unknown)=>Promise<unknown>):Promise<any>}
        const peers=async(id:string,input:unknown)=>id==='agent-adapter-opencode' ? adapter.call(input) : {id:id.replace('agent-adapter-',''),name:id,uiBundleId:id,actions:['adapter.probe']}
        const call=(command:unknown)=>service.call({action:'adapter.call',adapterId:'opencode',command},peers)
        const values:unknown[]=[]
        values.push(await service.call({action:'adapter.list'},peers))
        values.push(await call({action:'adapter.probe'}));values.push(await call({action:'attachment.remove',id:'opencode'}));values.push(await call({action:'adapter.probe'}))
        await assert.rejects(service.call({action:'terminal.launch',adapterId:'opencode',instanceId:'opencode',cwd:root},peers),/removed|移除/i)
        values.push(await call({action:'attachment.add',id:'opencode'}));values.push(await call({action:'adapter.probe'}))
        await assert.rejects(service.call({action:'adapter.call',adapterId:'unknown',command:{action:'attachment.add',id:'opencode'}},peers),/not registered/)
        const probes=(await readFile(join(root,'calls'),'utf8')).trim().split('\n').length
        assert.equal(probes,5,mode)
        let durations = 0
        const businessValues = JSON.parse(JSON.stringify(values, (key, value: unknown) => {
          if (key !== 'durationMs') return value
          assert.equal(typeof value, 'number')
          assert.ok(Number.isFinite(value) && (value as number) >= 0, `${mode}: valid measured duration`)
          durations++
          return undefined
        }))
        assert.equal(durations, 3, 'each direct probe reports a duration')
        if(mode==='off')baseline=businessValues;else assert.deepEqual(businessValues,baseline,mode)
        await ctx.fiber.dispose()
        await telemetry.shutdown()
        if (mode === 'on') {
          const operations=businessOperations(records).filter(item=>item.action==='agent.management.call')
          assert.equal(operations.length,8)
          assert.equal(operations.filter(item=>item.status==='failed').length,2)
          assert.ok(operations.filter(item=>item.status==='completed').every(item=>item.outcome?.outcome==='completed'))
          assert.ok(records.every(record => !JSON.stringify(record.attributes).includes(root)), 'command paths are not added to evidence attributes')
        } else if (mode === 'off') assert.equal(records.length, 0)
        else assert.ok(telemetry.state().failed + telemetry.state().timedOut + telemetry.state().dropped > 0)
      } finally { await ctx.fiber.dispose(); await telemetry.shutdown() }
    }
  } finally { restore(); await rm(root, { recursive: true, force: true }) }
})

caseTest('packaged Provider actions reach Control read-only operation evidence through Core', { category: 'trace-contract', reason: 'Exercises telemetry transport, correlation or failure isolation itself; evidence may deliberately be absent.',  skip: process.platform === 'win32', timeout: 20_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-provider-control-'))
  const restore = await fixture(root)
  const control = await createTeamsServer({ environmentPlugins: { defaults: [], disabled: [], config: {} }, dataFile: join(root, 'control.json'), agentToken: 'provider-agent' })
  let core: Awaited<ReturnType<typeof startCore>> | undefined
  try {
    const post = <T>(path: string, body: unknown, credential?: string) => requestJson<T>(`${control.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body) })
    const session = await post<Session>('/api/admin/bootstrap', { username: 'provider-owner', password: 'provider-owner-password' })
    const node = await post<NodeRegistration>('/api/nodes/register', { hostname: 'provider-node', platform: process.platform }, session.accessToken)
    const bundles=await managementBundles(join(root,'bundles'))
    await installClientPlatformFixture(join(root, 'core'), {}, Object.fromEntries(uiApiHostComponentIds.map(id => [id, [...SUPPORTED_UI_API_VERSIONS]])))
    core=await startCore({credential:'provider-local',dataDir:join(root,'core'),controlUrl:control.url,nodeId:node.nodeId,nodeCredential:node.credential,telemetryFlushMs:20,heartbeatMs:1000,initialBundles:bundles})
    const result=await requestJson<{result:{id:string;attached:boolean}}>(`http://127.0.0.1:${core.port}/api/bundles/agent-management/call`,{method:'POST',headers:{authorization:'Bearer provider-local','content-type':'application/json'},body:JSON.stringify({action:'adapter.call',adapterId:'opencode',command:{action:'attachment.remove',id:'opencode'}})})
    assert.deepEqual(result.result,{id:'opencode',attached:false})
    const agent = (path: string) => requestJson<{ operations: BusinessOperation[] }>(`${control.url}${path}`, { headers: { authorization: 'Bearer provider-agent' } })
    let operation: BusinessOperation | undefined
    let latest: BusinessOperation[] = []
    const deadline = Date.now() + 5000
    while (!operation && Date.now() < deadline) {
      const observed = await agent(`/api/agent/operations?nodeId=${encodeURIComponent(node.nodeId)}`)
      latest = observed.operations
      operation = observed.operations.find(item => item.action === 'agent.management.call' && item.status === 'completed')
      if (!operation) await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(operation, `Core forwards Provider outcome to Control: ${JSON.stringify(latest)}`)
    assert.deepEqual(operation.outcome, { outcome: 'completed' })
    assert.equal(operation.nodeId, node.nodeId)
    assert.ok(operation.components.some(item=>item.id==='agent-management'))
    assert.deepEqual((await agent(`/api/agent/operations?operationId=${encodeURIComponent(operation.operationId)}`)).operations[0], operation)
  } finally { await core?.close(); await control.close(); restore(); await rm(root, { recursive: true, force: true }) }
})

caseTest('Removed instances retain safe session access without implicit stop or reset', {category:'unit',reason:'Packaged management with recording execution peers distinguishes explicit safe calls from removal side effects and preserves native data.',timeout:30000},async()=>{
  const root=await mkdtemp(join(tmpdir(),'teams-removal-ownership-')),dataDir=join(root,'plugins/agent-management/data'),id='11111111-1111-4111-8111-111111111111'
  const ctx=new Context(),telemetry=setupTelemetry({serviceName:'removal-contract',enabled:false})
  telemetry.provide(ctx)
  try{
    await mkdir(dataDir,{recursive:true})
    const nativeFile=join(root,'native-history.json');await writeFile(nativeFile,'retained history')
    await writeFile(join(dataDir,'provider-state.json'),JSON.stringify({schemaVersion:2,legacyRemoved:[],removed:{pi:['pi'],opencode:['opencode']},attached:{}}))
    const installation={id,kind:'cli',entry:process.execPath,target:process.execPath,checkedAt:'2026-10-23T00:00:00Z',status:'ready'}
    await writeFile(join(dataDir,'agent-instances.json'),JSON.stringify([{adapterId:'codex',installation}]))
    const artifact=await packAgentManagement(releaseVersions.components['agent-management'],join(root,'management.json')),moduleFile=join(root,'management.mjs');await writeFile(moduleFile,artifact.files['business.js'])
    await ctx.plugin((await importFixtureModule(pathToFileURL(moduleFile).href)).default,{dataDir,extensions:testAgentExtensions(),...dormantComponentLifecycle()})
    const execution:string[]=[],launches:string[]=[]
    const peers=async(component:string,input:unknown):Promise<unknown>=>{
      const value=input as {action?:string;command?:{action:string}}
      if(component==='agent-execution'){execution.push(value.command!.action);return {retained:true}}
      const adapterId=component.replace('agent-adapter-','')
      if(value.action==='adapter.describe')return {id:adapterId,name:adapterId,uiBundleId:component,actions:['codex.session.status','codex.session.send','codex.session.stop','codex.session.reset','config.native.save'],...(adapterId==='codex'?{execution:{status:'codex.session.status',send:'codex.session.send',stop:'codex.session.stop',reset:'codex.session.reset'}}:{})}
      if(value.command?.action==='adapter.launch'){launches.push(adapterId);throw Error('Unexpected native launch')}
      if(value.command?.action==='adapter.probe')return adapterId==='chrys'?{status:{discovery:{state:'none',installations:[]}}}:{provider:{detected:false}}
      throw Error('Unexpected peer action '+JSON.stringify(input))
    }
    const service=ctx.get('agent-management') as {call(input:unknown,peer:typeof peers):Promise<any>}
    const adapter=(command:unknown)=>service.call({action:'adapter.call',adapterId:'codex',command},peers)
    await adapter({action:'attachment.remove',id});assert.deepEqual(execution,[])
    assert.deepEqual((await adapter({action:'instance.list'})).installations,[])
    assert.deepEqual((await adapter({action:'instance.list',includeRemoved:true})).installations,[installation])
    for(const adapterId of ['pi','opencode']){
      await assert.rejects(service.call({action:'terminal.launch',adapterId,instanceId:'other',cwd:root},peers),/identity does not match/)
      await assert.rejects(service.call({action:'terminal.launch',adapterId,instanceId:adapterId,cwd:root},peers),/移除|removed/)
    }
    await assert.rejects(service.call({action:'terminal.launch',adapterId:'codex',instanceId:'22222222-2222-4222-8222-222222222222',cwd:root},peers),/no longer managed/)
    assert.deepEqual(launches,[])
    assert.deepEqual(execution,[])
    assert.equal(await readFile(nativeFile,'utf8'),'retained history')
    assert.deepEqual((await service.call({action:'session.instances'},peers)).instances,[])
    for(const action of ['codex.session.status','codex.session.stop','codex.session.reset'])await adapter({action,id})
    assert.deepEqual(execution,['codex.session.status','codex.session.stop','codex.session.reset'])
    await assert.rejects(adapter({action:'codex.session.send',id,message:'blocked'}),/移除|removed/)
    await assert.rejects(adapter({action:'config.native.save',id}),/移除|removed/)
    const owner={adapterId:'codex',instanceId:id,environment:'local'}
    const safe=['native.capabilities','native.list','native.history','native.read','native.cancel','native.changes','native.options']
    for(const action of safe)await service.call({action:'native.call',owner,command:{action,sessionId:'existing-session'}},peers)
    assert.deepEqual(execution.slice(3),safe)
    await assert.rejects(service.call({action:'native.call',owner,command:{action:'native.send',sessionId:'existing-session',message:'blocked'}},peers),/移除|removed/)
    assert.equal(execution.length,10)
    assert.deepEqual(JSON.parse(await readFile(join(dataDir,'agent-instances.json'),'utf8')),[{adapterId:'codex',installation}])
  }finally{await ctx.fiber.dispose();await telemetry.shutdown();await rm(root,{recursive:true,force:true})}
})

caseTest('Removed iCode paths permit only the matching first-install controls', {
  category: 'unit', reason: 'Exercise the packaged management attachment boundary before the launcher exists. Never grant access to a removed installed instance.',
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'icode-install-controls-')), dataDir = join(root, 'plugins/agent-management/data')
  const ctx = new Context(), telemetry = setupTelemetry({ serviceName: 'icode-install-controls', enabled: false })
  telemetry.provide(ctx)
  try {
    const entry = join(root, 'icode'), id = '11111111-1111-4111-8111-111111111111'
    await mkdir(dataDir, { recursive: true })
    await writeFile(join(dataDir, 'provider-state.json'), JSON.stringify({ schemaVersion: 2, legacyRemoved: [], removed: { chrys: [entry] }, attached: {} }))
    const bundle = await packAgentManagement(releaseVersions.components['agent-management'], join(root, 'management.json'))
    const moduleFile = join(root, 'management.mjs')
    await writeFile(moduleFile, bundle.files['business.js'])
    await ctx.plugin((await importFixtureModule(pathToFileURL(moduleFile).href)).default, { dataDir, extensions: testAgentExtensions(), ...dormantComponentLifecycle() })
    const task = { id, installationEntry: entry, previousMethod: 'none' }
    const controls = ['operation-cancel', 'operation-abandon', 'operation-reconcile']
    const peers = async (component: string, input: unknown) => {
      const request = input as { action?: string; command?: { action: string } }
      if (request.action === 'adapter.describe') return { id: 'chrys', name: 'iCode', uiBundleId: component, actions: ['operation', 'operation-terminate', ...controls] }
      if (request.command?.action === 'operation') return { operation: task }
      return request.command?.action
    }
    const service = ctx.get('agent-management') as { call(input: unknown, peer: typeof peers): Promise<unknown> }
    const control = (action: string, operationId = id) => service.call({ action: 'adapter.call', adapterId: 'chrys', command: { action, operationId } }, peers)
    for (const action of controls) assert.equal(await control(action), action)
    await assert.rejects(control('operation-terminate'), /已从 Teams 移除/)
    await assert.rejects(control('operation-abandon', 'another'), /已从 Teams 移除/)
    task.previousMethod = 'pyapp'
    for (const action of controls) await assert.rejects(control(action), /已从 Teams 移除/)
  } finally { await ctx.fiber.dispose(); await telemetry.shutdown(); await rm(root, { recursive: true, force: true }) }
})
